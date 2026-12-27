import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withDb } from "../../src/db/client";
import { copyDemoCompany } from "../../src/db/seed";
import { DRAFT_IDLE_MS, type UserState } from "../../src/state/user-state";
import { userStateFor } from "../../src/state/user-state-stub";
import { callConfirmed, callTool, type ToolResult } from "../mcp";
import { type SignedIn, signUpAndConnect } from "../oauth";

// The draft's 24-hour alarm (step 11): every change to a draft sets the
// user's UserState alarm for a day later, and the alarm clears a draft that
// has sat unchanged that long. The tests can't wait a day, so they move the
// draft's updated_at back in storage and run the alarm at once with
// runDurableObjectAlarm.

const DARBAR = "info@datadarbar.example";
const DESK = "Oak Office Desk";
const HOUR = 60 * 60 * 1000;

let sana: SignedIn;
beforeAll(async () => {
  sana = await signUpAndConnect("Sana");
  await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, sana.claims.org_id as string));
});

let nextId = 700;
async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return (await callTool(name, args, nextId++, sana.accessToken)).result;
}
const clearDraft = async () => (await callConfirmed("clear_draft", {}, (nextId += 2), sana.accessToken)).result;
const stub = () => userStateFor({ orgId: sana.claims.org_id as string, userId: sana.claims.sub as string });
const alarmAt = () => runInDurableObject(stub(), (_o: UserState, state) => state.storage.getAlarm());
const lastChange = () => runInDurableObject(stub(), (_o: UserState, state) =>
  Date.parse(state.storage.sql.exec<{ updated_at: string }>("SELECT updated_at FROM draft").one().updated_at),
);
// Pretends the draft was last changed `ms` ago.
const ageDraft = (ms: number) => runInDurableObject(stub(), (_o: UserState, state) => {
  state.storage.sql.exec("UPDATE draft SET updated_at = ?", new Date(Date.now() - ms).toISOString());
});
const view = async () => (await call("view_draft", {})).structuredContent as { customer: string | null; lines: unknown[]; draft_version: number };

beforeEach(async () => {
  await clearDraft();
});

describe("the draft alarm", () => {
  it("is set for 24 hours after each change, and moves with every change", async () => {
    expect(await alarmAt()).toBeNull(); // no draft, no alarm
    await call("add_to_draft", { customer: DARBAR });
    const first = await lastChange();
    expect(await alarmAt()).toBe(first + DRAFT_IDLE_MS);

    await new Promise((r) => setTimeout(r, 5));
    await call("add_to_draft", { lines: [{ product: DESK, quantity: 1 }] });
    const second = await lastChange();
    expect(second).toBeGreaterThan(first);
    expect(await alarmAt()).toBe(second + DRAFT_IDLE_MS);
  });

  it("is not moved by reading the draft", async () => {
    await call("add_to_draft", { customer: DARBAR });
    const before = await alarmAt();
    await call("view_draft", {});
    expect(await alarmAt()).toBe(before);
  });

  it("clears a draft left unchanged for 24 hours", async () => {
    await call("add_to_draft", { customer: DARBAR, lines: [{ product: DESK, quantity: 2 }] });
    const { draft_version } = await view();
    await ageDraft(DRAFT_IDLE_MS + HOUR);

    expect(await runDurableObjectAlarm(stub())).toBe(true); // an alarm was set, and it ran
    const after = await view();
    expect(after.customer).toBeNull();
    expect(after.lines).toEqual([]);
    // The version moved on, so a preview of the expired draft can never be confirmed.
    expect(after.draft_version).toBeGreaterThan(draft_version);
    expect(await alarmAt()).toBeNull();
  });

  it("keeps a draft changed less than 24 hours ago, and sets the alarm again for the right time", async () => {
    // An alarm that comes early (a change raced it) must not clear a fresh draft.
    await call("add_to_draft", { customer: DARBAR, lines: [{ product: DESK, quantity: 1 }] });
    await ageDraft(23 * HOUR);
    const changed = await lastChange();

    await runDurableObjectAlarm(stub());
    const after = await view();
    expect(after.lines).toHaveLength(1);
    expect(await alarmAt()).toBe(changed + DRAFT_IDLE_MS);
  });

  it("still runs after the object has been evicted from memory, because the draft and alarm are in storage", async () => {
    await call("add_to_draft", { customer: DARBAR, lines: [{ product: DESK, quantity: 1 }] });
    await ageDraft(DRAFT_IDLE_MS + HOUR);
    // What happens when no requests arrive: the object leaves memory. Its
    // SQLite storage and its alarm stay, and the alarm wakes it again.
    await evictDurableObject(stub());

    expect(await runDurableObjectAlarm(stub())).toBe(true);
    expect((await view()).lines).toEqual([]);
  });

  it("is removed when the draft is cleared or submitted", async () => {
    await call("add_to_draft", { customer: DARBAR, lines: [{ product: DESK, quantity: 1 }] });
    expect(await alarmAt()).not.toBeNull();
    await clearDraft();
    expect(await alarmAt()).toBeNull();

    await call("add_to_draft", { customer: DARBAR, lines: [{ product: DESK, quantity: 1 }] });
    const preview = (await call("submit_draft", {})).structuredContent as { draft_version: number; confirmation: { confirmation_token: string } };
    const saved = await call("submit_draft", { confirmation_token: preview.confirmation.confirmation_token });
    expect(saved.isError).toBeFalsy();
    expect(await alarmAt()).toBeNull();
  });

  it("does nothing when there is no draft", async () => {
    const version = (await view()).draft_version;
    await runInDurableObject(stub(), (obj: UserState) => obj.alarm());
    expect((await view()).draft_version).toBe(version);
  });
});
