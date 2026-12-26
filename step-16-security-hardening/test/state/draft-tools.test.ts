import { env, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../../src/db/client";
import { copyDemoCompany } from "../../src/db/seed";
import { withTenant } from "../../src/db/tenant";
import type { UserState } from "../../src/state/user-state";
import { userStateFor } from "../../src/state/user-state-stub";
import { callConfirmed, callTool, rpc, type ToolResult } from "../mcp";
import { type SignedIn, signUpAndConnect } from "../oauth";

// The draft order tools (step 11): add_to_draft, view_draft, clear_draft and
// submit_draft. The draft lives in each user's UserState Durable Object, and
// submit_draft saves it to Neon with the same createOrder as create_order.

const DARBAR = "info@datadarbar.example";
const DESK = "Oak Office Desk";
const LAMP = "LED Desk Lamp";

let sana: SignedIn; // a company with the sample data
let omar: SignedIn; // another company, also with the sample data
beforeAll(async () => {
  sana = await signUpAndConnect("Sana");
  omar = await signUpAndConnect("Omar");
  await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, sana.claims.org_id as string));
  await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, omar.claims.org_id as string));
});

type DraftView = { customer: string | null; order_date: string | null; lines: { product: string; quantity: number }[]; units: number; draft_version: number };
type Submitted = { status: string; confirmation?: { confirmation_token: string }; order_id: number | null; total: number; draft_version: number; draft_cleared: boolean; lines: { product: string; quantity: number }[] };

let nextId = 100;
async function call(name: string, args: Record<string, unknown>, who: SignedIn): Promise<ToolResult> {
  return (await callTool(name, args, nextId++, who.accessToken)).result;
}
/** The whole way: asks, then says yes. */
const confirmed = async (name: string, who: SignedIn): Promise<ToolResult> => (await callConfirmed(name, {}, (nextId += 2), who.accessToken)).result;
const view = async (who: SignedIn) => (await call("view_draft", {}, who)).structuredContent as DraftView;
const stubOf = (who: SignedIn) => userStateFor({ orgId: who.claims.org_id as string, userId: who.claims.sub as string });

async function orderCount(who: SignedIn): Promise<number> {
  const orgId = who.claims.org_id as string;
  return withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, async (db) =>
    (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]!.n,
  );
}

describe("draft tool annotations", () => {
  it("marks each tool for what it does", async () => {
    const reply = await rpc<{ tools: { name: string; annotations?: Record<string, boolean> }[] }>("tools/list", {}, 1, sana.accessToken);
    const of = (name: string) => reply.result!.tools.find((t) => t.name === name)?.annotations;
    expect(of("add_to_draft")).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(of("view_draft")).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(of("clear_draft")).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(of("submit_draft")).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  });
});

describe("building a draft over several calls", () => {
  it("adds the customer and lines across calls, adding quantities for a product already there", async () => {
    await confirmed("clear_draft", sana);
    expect((await call("add_to_draft", { customer: DARBAR }, sana)).isError).toBeFalsy();
    expect((await call("add_to_draft", { lines: [{ product: "oak office desk", quantity: 2 }] }, sana)).isError).toBeFalsy();
    const third = await call("add_to_draft", { lines: [{ product: LAMP, quantity: 3 }, { product: DESK, quantity: 1 }] }, sana);
    expect(third.isError, JSON.stringify(third.content)).toBeFalsy();

    const draft = await view(sana);
    // The customer's and products' real names, from the company's own data.
    expect(draft.customer).toBe("Data Darbar Stores");
    expect(draft.lines).toEqual([
      { product: DESK, quantity: 3 },
      { product: LAMP, quantity: 3 },
    ]);
    expect(draft.units).toBe(6);
  });

  it("refuses a product the company doesn't have, and leaves the draft as it was", async () => {
    const before = await view(sana);
    const reply = await call("add_to_draft", { lines: [{ product: "Flux Capacitor", quantity: 1 }] }, sana);
    expect(reply.isError).toBe(true);
    expect(reply.content[0]!.text).toMatch(/draft was not changed/);
    expect(await view(sana)).toEqual(before);
  });

  it("keeps each company's draft apart: another company's user sees an empty draft", async () => {
    await confirmed("clear_draft", omar);
    const theirs = await view(omar);
    expect(theirs.lines).toEqual([]);
    expect(theirs.customer).toBeNull();
    expect((await view(sana)).lines.length).toBeGreaterThan(0);
  });
});

describe("submit_draft", () => {
  it("previews without saving, then saves with the preview's token and only then clears the draft", async () => {
    const before = await orderCount(sana);
    const preview = await call("submit_draft", {}, sana);
    expect(preview.isError, JSON.stringify(preview.content)).toBeFalsy();
    const shown = preview.structuredContent as Submitted;
    expect(shown.status).toBe("preview");
    expect(shown.order_id).toBeNull();
    expect(shown.draft_cleared).toBe(false);
    expect(preview.content[0]!.text).toMatch(/^NOT DONE YET\./);
    expect(await orderCount(sana)).toBe(before);
    expect((await view(sana)).lines.length).toBe(2); // the preview keeps the draft

    const saved = await call("submit_draft", { confirmation_token: shown.confirmation!.confirmation_token }, sana);
    expect(saved.isError, JSON.stringify(saved.content)).toBeFalsy();
    const created = saved.structuredContent as Submitted;
    expect(created.status).toBe("created");
    expect(created.order_id).toBeTypeOf("number");
    expect(created.total).toBe(shown.total);
    expect(created.draft_cleared).toBe(true);
    expect(await orderCount(sana)).toBe(before + 1);
    expect((await view(sana)).lines).toEqual([]);

    // A repeat can't make a second order: the draft is empty now.
    const again = await call("submit_draft", { confirmation_token: shown.confirmation!.confirmation_token }, sana);
    expect(again.isError).toBe(true);
    expect(await orderCount(sana)).toBe(before + 1);
  });

  it("refuses to confirm when the draft changed after the preview, and saves nothing", async () => {
    await confirmed("clear_draft", sana);
    await call("add_to_draft", { customer: DARBAR, lines: [{ product: DESK, quantity: 1 }] }, sana);
    const shown = (await call("submit_draft", {}, sana)).structuredContent as Submitted;
    await call("add_to_draft", { lines: [{ product: LAMP, quantity: 5 }] }, sana);

    const before = await orderCount(sana);
    const reply = await call("submit_draft", { confirmation_token: shown.confirmation!.confirmation_token }, sana);
    // Asked again, about the draft as it is now.
    expect(reply.structuredContent).toMatchObject({ status: "preview", order_id: null, units: 6 });
    expect(reply.content[0]!.text).toMatch(/Something changed since you were asked/);
    expect(await orderCount(sana)).toBe(before);
    expect((await view(sana)).lines.length).toBe(2);
  });

  it("no longer takes a yes from the model: confirmed: true is refused", async () => {
    const reply = await call("submit_draft", { confirmed: true }, sana);
    expect(reply.isError).toBe(true);
  });

  it("keeps the draft when the order can't be saved", async () => {
    // A product that was in the catalog when it was added and has gone since
    // (written straight into the object, as if renamed after it was added).
    await confirmed("clear_draft", sana);
    await call("add_to_draft", { customer: DARBAR, lines: [{ product: DESK, quantity: 1 }] }, sana);
    await runInDurableObject(stubOf(sana), async (_i: UserState, state) => {
      state.storage.sql.exec("INSERT INTO draft_lines (product_key, product, quantity, position) VALUES ('retired chair', 'Retired Chair', 1, 1)");
    });
    const draft = await view(sana);

    const before = await orderCount(sana);
    const reply = await call("submit_draft", {}, sana);
    expect(reply.isError).toBe(true);
    expect(reply.content[0]!.text).toMatch(/Your draft is kept/);
    expect(await orderCount(sana)).toBe(before);
    expect((await view(sana)).lines).toEqual(draft.lines);
  });

  it("says what's missing for an empty draft or one with no customer", async () => {
    await confirmed("clear_draft", sana);
    expect((await call("submit_draft", {}, sana)).content[0]!.text).toMatch(/no products yet/);
    await call("add_to_draft", { lines: [{ product: DESK, quantity: 1 }] }, sana);
    expect((await call("submit_draft", {}, sana)).content[0]!.text).toMatch(/no customer yet/);
  });
});

describe("clear_draft", () => {
  it("empties the draft, and clearing again changes nothing", async () => {
    await call("add_to_draft", { customer: DARBAR, lines: [{ product: DESK, quantity: 1 }] }, sana);
    const first = await confirmed("clear_draft", sana);
    expect(first.isError).toBeFalsy();
    const version = (first.structuredContent as { draft_version: number }).draft_version;
    const second = await confirmed("clear_draft", sana);
    expect((second.structuredContent as { draft_version: number }).draft_version).toBe(version);
    expect((await view(sana)).lines).toEqual([]);
  });
});
