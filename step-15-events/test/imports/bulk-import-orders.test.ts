import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withTenant } from "../../src/db/tenant";
import { callTool, rpc } from "../mcp";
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
    const { result } = await callTool("bulk_import_orders", { csv: CSV }, 1, admin.accessToken);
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
    const first = await callTool("bulk_import_orders", { csv: CSV }, 1, admin.accessToken);
    const second = await callTool("bulk_import_orders", { csv: CSV }, 2, admin.accessToken);
    expect(first.result.structuredContent!.import_id).not.toBe(second.result.structuredContent!.import_id);
  });

  it("refuses a bad header and records nothing", async () => {
    const before = (await importsOf(orgId)).length;
    const { result } = await callTool("bulk_import_orders", { csv: "ref,date,who,what,how_many\nA,2026-11-02,x,y,1" }, 1, admin.accessToken);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain(`must be exactly "${HEADER}"`);
    expect((await importsOf(orgId)).length).toBe(before);
  });

  it("refuses a company in the arguments: the company only ever comes from the token", async () => {
    const other = await signUpAndConnect("Import other company");
    const otherOrg = other.claims.org_id as string;
    const reply = await callTool("bulk_import_orders", { csv: CSV, org_id: otherOrg }, 1, admin.accessToken);
    expect(reply.result.isError).toBe(true);
    expect(await importsOf(otherOrg)).toEqual([]);
  });

  it("is refused for a member, who isn't an admin", async () => {
    const member = await signUpAndConnect("Import member");
    await env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?')
      .bind("member", member.claims.sub, member.claims.org_id)
      .run();
    const { result } = await callTool("bulk_import_orders", { csv: CSV }, 1, member.accessToken);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("only company admins can import orders");
    expect(await importsOf(member.claims.org_id as string)).toEqual([]);
  });
});
