import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../../src/db/client";
import { copyDemoCompany } from "../../src/db/seed";
import { withTenant } from "../../src/db/tenant";
import { MAX_DOCUMENT_CHARACTERS, MAX_RULES } from "../../src/retrieval/split";
import { callConfirmed, callTool, rpc } from "../mcp";
import { type SignedIn, signUpAndConnect } from "../oauth";

// add_policy_document through the real /mcp endpoint, as an admin of a
// shared-tier company (A), an admin of a dedicated-tier company (B), and a
// member who was demoted. Embeddings come from the test embedder.

type Company = { user: SignedIn; orgId: string; tier: "shared" | "dedicated" };
type Saved = {
  status: "preview" | "saved";
  document: { document_id: string; file: string; title: string; rules: { line: number; content: string }[] };
  replaces: { title: string; passages: number } | null;
};

const ownerUrl = (c: Company) => (c.tier === "dedicated" ? env.TEST_OWNER_DEDICATED_DATABASE_URL : env.TEST_OWNER_DATABASE_URL);

async function makeCompany(name: string, tier: Company["tier"]): Promise<Company> {
  const user = await signUpAndConnect(name);
  const orgId = user.claims.org_id as string;
  if (tier === "dedicated") {
    await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, (db) =>
      db.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_DEDICATED_1')", [orgId]),
    );
  }
  const c: Company = { user, orgId, tier };
  await withDb(ownerUrl(c), (db) => copyDemoCompany(db, orgId));
  return c;
}

const co = {} as Record<"A" | "B", Company>;
beforeAll(async () => {
  [co.A, co.B] = await Promise.all([makeCompany("Add policy A", "shared"), makeCompany("Add policy B", "dedicated")]);
});

// What the owner sees stored for a company, bypassing the tool.
async function stored(c: Company, documentId: string) {
  return withTenant(ownerUrl(c), { orgId: c.orgId }, async (db) => {
    const doc = await db.query<{ title: string; updated_by: string }>(
      "SELECT title, updated_by FROM policy_documents WHERE org_id = $1 AND document_id = $2",
      [c.orgId, documentId],
    );
    const passages = await db.query<{ line: number; content: string }>(
      "SELECT line, content FROM policy_passages WHERE org_id = $1 AND document_id = $2 ORDER BY line",
      [c.orgId, documentId],
    );
    return { doc: doc.rows[0] ?? null, passages: passages.rows };
  });
}

const add = (c: Company, args: Record<string, unknown>) => callTool("add_policy_document", args, 1, c.user.accessToken);
const save = (c: Company, args: Record<string, unknown>) => callConfirmed("add_policy_document", args, 1, c.user.accessToken);

const SHIPPING_V1 =
  "# Shipping\nOwner: Operations lead.\n\n" +
  "1. Orders over 500 dollars ship free within the country.\n" +
  "2. Express shipping costs 25 dollars and must be paid by the customer.\n" +
  "3. Pallet deliveries need two working days of notice.\n";
const SHIPPING_V2 = "# Shipping\nOwner: Operations lead.\n\n1. Orders over 750 dollars ship free within the country.\n2. Pallet deliveries need three working days of notice.\n";

describe("add_policy_document for an admin", () => {
  it("previews without saving: the rules with the lines they will be cited by", async () => {
    const reply = await add(co.A, { file: "shipping.md", content: SHIPPING_V1 });
    expect(reply.result.isError, JSON.stringify(reply.result.content)).toBeFalsy();
    const out = reply.result.structuredContent as Saved;
    expect(out.status).toBe("preview");
    expect(out.replaces).toBeNull();
    expect(out.document).toMatchObject({ document_id: "shipping", file: "shipping.md", title: "Shipping" });
    expect(out.document.rules.map((r) => r.line)).toEqual([4, 5, 6]);
    expect(reply.result.content[0]!.text).toMatch(/^NOT DONE YET/);
    expect((await stored(co.A, "shipping")).doc).toBeNull();
  });

  it("saves once confirmed, and search_sales_policy then cites the new rule", async () => {
    const reply = await save(co.A, { file: "shipping.md", content: SHIPPING_V1 });
    expect(reply.result.isError, JSON.stringify(reply.result.content)).toBeFalsy();
    expect((reply.result.structuredContent as Saved).status).toBe("saved");

    const s = await stored(co.A, "shipping");
    expect(s.doc).toEqual({ title: "Shipping", updated_by: co.A.user.claims.sub });
    expect(s.passages.map((p) => p.line)).toEqual([4, 5, 6]);

    const search = await callTool("search_sales_policy", { question: "Does express shipping cost extra?" }, 2, co.A.user.accessToken);
    const found = search.result.structuredContent as { abstained: boolean; passages: { file: string; line: number }[] };
    expect(found.abstained).toBe(false);
    expect(found.passages.some((p) => p.file === "shipping.md" && p.line === 5)).toBe(true);
  });

  it("replaces the previous version in full: the preview says what goes, and old rules are gone after saving", async () => {
    const preview = (await add(co.A, { file: "shipping.md", content: SHIPPING_V2 })).result.structuredContent as Saved;
    expect(preview.replaces).toEqual({ title: "Shipping", passages: 3 });
    expect((await stored(co.A, "shipping")).passages).toHaveLength(3);

    const saved = (await save(co.A, { file: "shipping.md", content: SHIPPING_V2 })).result.structuredContent as Saved;
    expect(saved).toMatchObject({ status: "saved", replaces: { passages: 3 } });
    const s = await stored(co.A, "shipping");
    expect(s.passages.map((p) => p.line)).toEqual([4, 5]);
    expect(s.passages.map((p) => p.content).join(" ")).not.toMatch(/Express|two working days/);
  });

  it("is idempotent: saving the same document again leaves the same rules", async () => {
    await save(co.A, { file: "shipping.md", content: SHIPPING_V2 });
    const s = await stored(co.A, "shipping");
    expect(s.passages.map((p) => p.content)).toEqual(["Orders over 750 dollars ship free within the country.", "Pallet deliveries need three working days of notice."]);
  });

  it("works for a dedicated-tier company, in its own database, and leaves the other company's document alone", async () => {
    const reply = await save(co.B, { file: "shipping.md", content: SHIPPING_V1 });
    expect(reply.result.isError, JSON.stringify(reply.result.content)).toBeFalsy();
    expect((await stored(co.B, "shipping")).passages).toHaveLength(3);
    // The shared database holds nothing for B, and A's version is unchanged.
    const inShared = await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId: co.B.orgId }, async (db) =>
      (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [co.B.orgId])).rows[0]!.n,
    );
    expect(inShared).toBe(0);
    expect((await stored(co.A, "shipping")).passages).toHaveLength(2);
  });
});

describe("add_policy_document refuses clearly", () => {
  const refuse = async (c: Company, args: Record<string, unknown>) => {
    const reply = await add(c, args);
    expect(reply.result.isError).toBe(true);
    return reply.result.content[0]!.text;
  };

  it("refuses a document longer than the limit, and saves nothing", async () => {
    const long = "# Long\n\n" + Array.from({ length: 30 }, (_, i) => `${i + 1}. ${"Every word of this rule counts. ".repeat(9)}`).join("\n");
    expect(long.length).toBeGreaterThan(MAX_DOCUMENT_CHARACTERS);
    const text = await refuse(co.A, { file: "long.md", content: long });
    expect(text).toMatch(new RegExp(`limit is ${MAX_DOCUMENT_CHARACTERS}.*Split it into smaller documents.*Nothing was saved`));
    expect((await stored(co.A, "long")).doc).toBeNull();
  });

  it("refuses too many rules", async () => {
    const many = "# Many\n\n" + Array.from({ length: MAX_RULES + 1 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n");
    expect(await refuse(co.A, { file: "many.md", content: many })).toMatch(new RegExp(`${MAX_RULES + 1} rules; the limit is ${MAX_RULES}`));
  });

  it("refuses content far over the limit before reading it", async () => {
    expect(await refuse(co.A, { file: "huge.md", content: "x".repeat(100_001) })).toMatch(/far too large/);
  });

  it("refuses a document with no numbered rules, and a bad file name", async () => {
    expect(await refuse(co.A, { file: "empty.md", content: "# Empty\n\nJust prose, no rules.\n" })).toMatch(/no numbered rules/);
    expect(await refuse(co.A, { file: "../Shipping.txt", content: SHIPPING_V1 })).toMatch(/file must be a name like discounts\.md/);
  });

  it("gives a member a 403 and changes nothing, even with a made-up token", async () => {
    const member = await makeCompany("Add policy member", "shared");
    await env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?')
      .bind("member", member.user.claims.sub, member.orgId)
      .run();
    for (const confirmation_token of [undefined, "v1.made-up.token"]) {
      const text = await refuse(member, { file: "shipping.md", content: SHIPPING_V1, confirmation_token });
      expect(text).toMatch(/^403 Forbidden: only company admins can add or replace policy documents/);
    }
    expect((await stored(member, "shipping")).doc).toBeNull();
  });
});

describe("add_policy_document's annotations", () => {
  it("is a destructive, idempotent write that stays inside the server", async () => {
    const reply = await rpc<{ tools: { name: string; annotations: Record<string, boolean> }[] }>("tools/list", {}, 1, co.A.user.accessToken);
    const tool = reply.result!.tools.find((t) => t.name === "add_policy_document")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
  });
});
