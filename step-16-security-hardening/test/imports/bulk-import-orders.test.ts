import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../../src/db/client";
import { copyDemoCompany } from "../../src/db/seed";
import { withTenant } from "../../src/db/tenant";
import { callConfirmed, callTool, modernRpc, rpc } from "../mcp";
import { type SignedIn, signUpAndConnect } from "../oauth";

// bulk_import_orders (step 12): records the import for the caller's own
// company, queues its rows and answers with an import ID straight away.

const HEADER = "order_ref,order_date,customer,product,quantity";
const CSV = [
  HEADER,
  "OLD-1,2026-11-02,info@datadarbar.example,Oak Office Desk,2",
  "OLD-1,2026-11-02,info@datadarbar.example,Ergonomic Chair,4",
  "OLD-2,2026-11-03,info@datadarbar.example,Oak Office Desk,1",
].join("\n");

type ImportRow = { org_id: string; started_by: string; status: string; rows_total: number; messages_total: number };

async function importsOf(orgId: string): Promise<ImportRow[]> {
  return withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, async (db) =>
    (await db.query<ImportRow>("SELECT org_id, started_by, status, rows_total, messages_total FROM imports WHERE org_id = $1", [orgId])).rows,
  );
}

let admin: SignedIn;
let orgId: string;

beforeAll(async () => {
  admin = await signUpAndConnect("Import admin");
  orgId = admin.claims.org_id as string;
});

describe("bulk_import_orders", () => {
  it("is listed as a write that only adds and isn't idempotent", async () => {
    const reply = await rpc<{ tools: { name: string; annotations?: Record<string, boolean> }[] }>("tools/list", {}, 1, admin.accessToken);
    const tool = reply.result!.tools.find((t) => t.name === "bulk_import_orders");
    expect(tool?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  });

  it("records a queued import for the caller's company and returns its ID straight away", async () => {
    const { result } = await callConfirmed("bulk_import_orders", { csv: CSV }, 1, admin.accessToken);
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ status: "queued", rows: 3, orders: 2, messages: 1 });
    const importId = result.structuredContent!.import_id as string;
    expect(importId).toMatch(/^[0-9a-f-]{36}$/);
    const rows = await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, async (db) =>
      (await db.query<ImportRow>("SELECT org_id, started_by, status, rows_total, messages_total FROM imports WHERE import_id = $1", [importId])).rows,
    );
    // The Worker's own queue consumer runs in the tests too, so by now it may
    // already have picked the import up. Any of these means it was recorded.
    expect(rows).toEqual([{ org_id: orgId, started_by: admin.claims.sub, status: expect.stringMatching(/^(queued|running|finished)$/), rows_total: 3, messages_total: 1 }]);
  });

  it("each call is a new import", async () => {
    const first = await callConfirmed("bulk_import_orders", { csv: CSV }, 1, admin.accessToken);
    const second = await callConfirmed("bulk_import_orders", { csv: CSV }, 2, admin.accessToken);
    expect(first.result.structuredContent!.import_id).not.toBe(second.result.structuredContent!.import_id);
  });

  it("says when the same file was imported before, and only in the company that did", async () => {
    const who = await signUpAndConnect("Repeat import");
    const other = await signUpAndConnect("Repeat import, other company");
    // With the demo customers and products, so the file's orders are really saved.
    await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, who.claims.org_id as string));
    const asked = async (user: SignedIn, csv: string) =>
      ((await callTool("bulk_import_orders", { csv }, 1, user.accessToken)).result.structuredContent!.confirmation as { summary: string }).summary;
    const BEFORE = "This file was already imported";

    expect(await asked(who, CSV)).not.toContain(BEFORE);
    await callConfirmed("bulk_import_orders", { csv: CSV }, 1, who.accessToken);
    expect(await asked(who, CSV)).toContain(`${BEFORE} on ${new Date().toISOString().slice(0, 10)}`);
    // In an app with forms, as Claude is: the warning comes first, and the usual word isn't enough.
    type Form = { resultType?: string; isError?: boolean; requestState?: string; inputRequests?: { confirm: { params: { message: string } } } };
    const form = async (extra: Record<string, unknown> = {}) =>
      (await modernRpc<Form>("tools/call", { name: "bulk_import_orders", arguments: { csv: CSV }, ...extra }, who.accessToken, { elicitation: { form: {} } })).result!;
    const answer = async (word: string) => {
      const first = await form();
      expect(first.inputRequests!.confirm.params.message).toMatch(/^CAREFUL: This file was already imported on/);
      return form({ requestState: first.requestState, inputResponses: { confirm: { action: "accept", content: { typed: word } } } });
    };
    expect((await answer("IMPORT")).isError).toBe(true);
    expect((await answer("import again")).isError).toBeFalsy();

    // Saved again by Excel: another line ending, a byte-order mark, a blank last line.
    expect(await asked(who, `\uFEFF${CSV.replaceAll("\n", "\r\n")}\r\n\r\n`)).toContain(BEFORE);
    expect(await asked(who, CSV.replace("Desk,2", "Desk,3"))).not.toContain(BEFORE);
    expect(await asked(other, CSV)).not.toContain(BEFORE);

    // An import that ended without saving a line doesn't count.
    await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId: who.claims.org_id as string }, (db) =>
      db.query("UPDATE imports SET status = 'finished', rows_done = 0, rows_failed = rows_total WHERE org_id = $1", [who.claims.org_id]));
    expect(await asked(who, CSV)).not.toContain(BEFORE);
  });

  it("refuses a bad header and records nothing", async () => {
    const before = (await importsOf(orgId)).length;
    const { result } = await callConfirmed("bulk_import_orders", { csv: "ref,date,who,what,how_many\nA,2026-11-02,x,y,1" }, 1, admin.accessToken);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain(`must be exactly "${HEADER}"`);
    expect((await importsOf(orgId)).length).toBe(before);
  });

  it("refuses a company in the arguments: the company only ever comes from the token", async () => {
    const other = await signUpAndConnect("Import other company");
    const otherOrg = other.claims.org_id as string;
    const reply = await callConfirmed("bulk_import_orders", { csv: CSV, org_id: otherOrg }, 1, admin.accessToken);
    expect(reply.result.isError).toBe(true);
    expect(await importsOf(otherOrg)).toEqual([]);
  });

  it("is refused for a member, who isn't an admin", async () => {
    const member = await signUpAndConnect("Import member");
    await env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?')
      .bind("member", member.claims.sub, member.claims.org_id)
      .run();
    const { result } = await callConfirmed("bulk_import_orders", { csv: CSV }, 1, member.accessToken);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("only company admins can import orders");
    expect(await importsOf(member.claims.org_id as string)).toEqual([]);
  });
});
