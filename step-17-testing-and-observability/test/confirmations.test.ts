import { env } from "cloudflare:test";
import { createRequestStateCodec } from "@modelcontextprotocol/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Binding, bindingText } from "../src/confirm/bind";
import { CONFIRMATION_SECONDS } from "../src/confirm/confirm";
import { withDb } from "../src/db/client";
import { copyDemoCompany } from "../src/db/seed";
import { callTool, modernRpc, rpc, type ToolResult } from "./mcp";
import { connectToCompany, type SignedIn, signUpAndConnect } from "./oauth";

// Confirmations (step 16, src/confirm/): a tool that can't be undone does
// nothing until the person has said yes to exactly that action, and a
// confirmation is worth nothing to anyone else or for anything else. Most tests
// use remove_member, because it is the easiest to check: is the person still there?

type FormResult = Partial<ToolResult> & {
  resultType?: string;
  requestState?: string;
  inputRequests?: { confirm: { method: string; params: { mode?: string; message: string; requestedSchema: { properties: Record<string, unknown>; required: string[] } } } };
};
type Extra = { inputResponses?: Record<string, unknown>; requestState?: string };

const FORMS = { elicitation: { form: {} } };
/** A call from an app that can show forms. */
async function formCall(who: SignedIn, name: string, args: Record<string, unknown>, extra: Extra = {}, capabilities: Record<string, unknown> = FORMS): Promise<FormResult> {
  const reply = await modernRpc<FormResult>("tools/call", { name, arguments: args, ...extra }, who.accessToken, capabilities);
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  return reply.result!;
}
const typed = (text: string) => ({ confirm: { action: "accept", content: { typed: text } } });
/** A call from an app that can't. */
const plainCall = async (who: SignedIn, name: string, args: Record<string, unknown>) => (await callTool(name, args, 1, who.accessToken)).result;
const tokenIn = (r: ToolResult) => (r.structuredContent!.confirmation as { confirmation_token: string }).confirmation_token;

async function emailOf(userId: unknown): Promise<string> {
  return (await env.DB.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(userId).first<{ email: string }>())!.email;
}
async function join(userId: unknown, orgId: unknown, role = "member"): Promise<void> {
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}
async function isMember(userId: unknown, orgId: unknown): Promise<boolean> {
  return (await env.DB.prepare('SELECT 1 AS ok FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(userId, orgId).first()) !== null;
}

/** A company with its admin and one member, who the admin will try to remove. */
type Team = { admin: SignedIn; orgId: string; personId: string; email: string };
async function team(): Promise<Team> {
  const [admin, person] = await Promise.all([signUpAndConnect("Confirming admin"), signUpAndConnect("Sara Member")]);
  const orgId = admin.claims.org_id as string;
  await join(person.claims.sub, orgId);
  return { admin, orgId, personId: person.claims.sub as string, email: await emailOf(person.claims.sub) };
}
const stillThere = (t: Team) => isMember(t.personId, t.orgId);

function expectRefused(result: FormResult, text: RegExp = /isn't valid for this call/) {
  expect(result.resultType ?? "complete").toBe("complete");
  expect(result.isError).toBe(true);
  expect(result.content![0]!.text).toMatch(/^Not confirmed, so nothing was done\./);
  expect(result.content![0]!.text).toMatch(text);
}

afterEach(() => {
  vi.restoreAllMocks();
});
const later = (seconds: number) => {
  const at = Date.now() + seconds * 1000;
  vi.spyOn(Date, "now").mockReturnValue(at);
};

describe("what a confirmation is bound to", () => {
  const base: Binding = {
    tenant: { orgId: "org-a", userId: "user-1", clientId: "app-1" },
    tool: "remove_member",
    args: { email: "sara@example.com" },
    channel: "form",
  };

  it("is exactly this text", () => {
    expect(bindingText(base)).toBe('["stockroom-confirmation",1,"org-a","user-1","app-1","remove_member","form",{"email":"sara@example.com"}]');
  });

  it.each<[string, Binding]>([
    ["company", { ...base, tenant: { ...base.tenant, orgId: "org-b" } }],
    ["user", { ...base, tenant: { ...base.tenant, userId: "user-2" } }],
    ["app", { ...base, tenant: { ...base.tenant, clientId: "app-2" } }],
    ["tool", { ...base, tool: "invite_member" }],
    ["channel", { ...base, channel: "token" }],
    ["arguments", { ...base, args: { email: "bilal@example.com" } }],
  ])("changes with another %s", (_what, other) => {
    expect(bindingText(other)).not.toBe(bindingText(base));
  });

  it("is the same for the same arguments in another order, however deep, but not for lists in another order", () => {
    const text = (args: Record<string, unknown>) => bindingText({ ...base, args });
    expect(text({ b: { y: 1, x: 2 }, a: 1, gone: undefined })).toBe(text({ a: 1, b: { x: 2, y: 1 } }));
    expect(text({ lines: [1, 2] })).not.toBe(text({ lines: [2, 1] }));
  });
});

describe("an app that can show forms", () => {
  it("gets a form that says what will happen and asks for the email, and nothing is done yet", async () => {
    const t = await team();
    const asked = await formCall(t.admin, "remove_member", { email: t.email });
    expect(asked.resultType).toBe("input_required");
    expect(asked.requestState).toMatch(/^v1\./);
    const { method, params } = asked.inputRequests!.confirm;
    expect(method).toBe("elicitation/create");
    expect(params.mode ?? "form").toBe("form");
    expect(params.message).toContain(`Remove Sara Member <${t.email}> (member) from your company.`);
    expect(params.message).toContain(`type ${t.email}`);
    // One text field and nothing else: never a password, token or payment detail.
    expect(Object.keys(params.requestedSchema.properties)).toEqual(["typed"]);
    // No fallback token beside the form for the model to pick up.
    expect(JSON.stringify(asked)).not.toContain("confirmation_token");
    expect(await stillThere(t)).toBe(true);
  });

  it("goes ahead once the person typed it, in any case and with stray spaces", async () => {
    const t = await team();
    const { requestState } = await formCall(t.admin, "remove_member", { email: t.email });
    const done = await formCall(t.admin, "remove_member", { email: t.email }, { requestState, inputResponses: typed(`  ${t.email.toUpperCase()} `) });
    expect(done.isError, JSON.stringify(done.content)).toBeFalsy();
    expect(done.structuredContent).toMatchObject({ status: "removed" });
    expect(await stillThere(t)).toBe(false);
  });

  it('counts "elicitation: {}" as able to show forms', async () => {
    const t = await team();
    expect((await formCall(t.admin, "remove_member", { email: t.email }, {}, { elicitation: {} })).resultType).toBe("input_required");
  });

  it("asks again when the state comes back without an answer", async () => {
    const t = await team();
    const { requestState } = await formCall(t.admin, "remove_member", { email: t.email });
    expect((await formCall(t.admin, "remove_member", { email: t.email }, { requestState })).resultType).toBe("input_required");
    expect(await stillThere(t)).toBe(true);
  });
});

describe("a retry is refused, and nothing is done, when", () => {
  let t: Team;
  let state: string;
  const retry = (extra: Extra, args: Record<string, unknown> = { email: t.email }, who = t.admin) => formCall(who, "remove_member", args, { inputResponses: typed(t.email), ...extra });
  beforeAll(async () => {
    t = await team();
    state = (await formCall(t.admin, "remove_member", { email: t.email })).requestState!;
  });
  afterEach(async () => {
    expect(await stillThere(t)).toBe(true);
  });

  it("the state is missing", async () => {
    expectRefused(await retry({}));
  });

  it("the state was changed, in its contents or its seal, or made up", async () => {
    const [v, body, mac] = state.split(".") as [string, string, string];
    // The contents are readable, so give it a far later expiry and keep the seal.
    const decoded = JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/"))) as { exp: number };
    const longer = btoa(JSON.stringify({ ...decoded, exp: decoded.exp + 86_400_000 })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expectRefused(await retry({ requestState: `${v}.${longer}.${mac}` }));
    expectRefused(await retry({ requestState: `${v}.${body}.${mac.startsWith("A") ? "B" : "A"}${mac.slice(1)}` }));
    expectRefused(await retry({ requestState: "made up" }));
  });

  it("it has expired", async () => {
    later(CONFIRMATION_SECONDS + 5);
    expectRefused(await retry({ requestState: state }), /It has expired: a confirmation works for 5 minutes/);
  });

  it("the arguments changed: a yes to removing one person doesn't remove another", async () => {
    const other = await signUpAndConnect("Bilal Member");
    await join(other.claims.sub, t.orgId);
    const email = await emailOf(other.claims.sub);
    expectRefused(await retry({ requestState: state, inputResponses: typed(email) }, { email }));
    expect(await isMember(other.claims.sub, t.orgId)).toBe(true);
  });

  it("it was for another tool", async () => {
    const invite = await formCall(t.admin, "invite_member", { email: t.email.replace("@", "+new@") });
    expect(invite.resultType).toBe("input_required");
    expectRefused(await retry({ requestState: invite.requestState }));
  });

  it("it is another admin's, in the same company", async () => {
    const colleague = await signUpAndConnect("Second admin");
    await join(colleague.claims.sub, t.orgId, "admin");
    const here = await connectToCompany(await emailOf(colleague.claims.sub), t.orgId);
    expectRefused(await retry({ requestState: state }, undefined, here));
  });

  it("it comes from the same person's other app", async () => {
    const otherApp = await connectToCompany(await emailOf(t.admin.claims.sub), t.orgId);
    expect(otherApp.claims.sub).toBe(t.admin.claims.sub);
    expectRefused(await retry({ requestState: state }, undefined, otherApp));
  });

  it("the wrong text was typed", async () => {
    expectRefused(await retry({ requestState: state, inputResponses: typed("yes") }), /didn't type/);
    expectRefused(await retry({ requestState: state, inputResponses: { confirm: { action: "accept", content: {} } } }), /didn't type/);
  });

  it.each(["decline", "cancel"])("the person chose %s", async (action) => {
    expectRefused(await retry({ requestState: state, inputResponses: { confirm: { action } } }), /said no or closed the form/);
  });

  it("the model sends a confirmation_token instead, though the app can show forms", async () => {
    const token = tokenIn(await plainCall(t.admin, "remove_member", { email: t.email }));
    expectRefused(await formCall(t.admin, "remove_member", { email: t.email, confirmation_token: token }), /confirmation_token isn't accepted/);
  });

  it("the model sends the form's state as a confirmation_token, to skip the typing", async () => {
    expectRefused(await plainCall(t.admin, "remove_member", { email: t.email, confirmation_token: state }));
  });

  it("the server has no usable key: it stops instead of going ahead unsealed", async () => {
    const key = env.CONFIRMATION_KEY;
    try {
      for (const broken of ["too short", undefined]) {
        (env as { CONFIRMATION_KEY?: string }).CONFIRMATION_KEY = broken;
        for (const result of [await formCall(t.admin, "remove_member", { email: t.email }), await retry({ requestState: state }), await plainCall(t.admin, "remove_member", { email: t.email })]) {
          expect(result.isError).toBe(true);
          expect(result.content![0]!.text).toMatch(/couldn't be checked just now, so nothing was done/);
        }
      }
    } finally {
      env.CONFIRMATION_KEY = key;
    }
  });
});

describe("a confirmation replayed by a user from another company", () => {
  // The worst case: both admins may remove members, and the SAME person is a
  // member of both companies, so the tool, arguments, summary and typed word are
  // all identical. Only who is calling differs.
  let a: Team;
  let b: SignedIn;
  const inB = () => isMember(a.personId, b.claims.org_id);
  beforeAll(async () => {
    [a, b] = await Promise.all([team(), signUpAndConnect("Admin of another company")]);
    await join(a.personId, b.claims.org_id);
  });

  it("is refused for a form, in both companies' favour, and still works for its owner", async () => {
    const { requestState } = await formCall(a.admin, "remove_member", { email: a.email });
    expectRefused(await formCall(b, "remove_member", { email: a.email }, { requestState, inputResponses: typed(a.email) }));
    expect(await inB()).toBe(true);
    expect(await stillThere(a)).toBe(true);

    const token = tokenIn(await plainCall(a.admin, "remove_member", { email: a.email }));
    expectRefused(await plainCall(b, "remove_member", { email: a.email, confirmation_token: token }));
    expect(await inB()).toBe(true);

    // The stranger's tries didn't use it up.
    const done = await formCall(a.admin, "remove_member", { email: a.email }, { requestState, inputResponses: typed(a.email) });
    expect(done.structuredContent).toMatchObject({ status: "removed" });
    expect(await inB()).toBe(true);
  });

  // Above, the user and app differ too. Here a state is sealed with the real key
  // and only ONE part wrong, so each part is shown to matter on its own.
  it("is refused when the company is the only difference, and so for every other part", async () => {
    const shownText = ((await plainCall(b, "remove_member", { email: a.email })).structuredContent!.confirmation as { summary: string }).summary;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(shownText));
    const shown = [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, "0")).join("");
    const right: Binding = {
      tenant: { orgId: b.claims.org_id as string, userId: b.claims.sub as string, clientId: (b.claims.client_id ?? b.claims.azp) as string },
      tool: "remove_member",
      args: { email: a.email },
      channel: "form",
    };
    const seal = (binding: Binding) =>
      createRequestStateCodec<{ id: string; shown: string }>({ key: env.CONFIRMATION_KEY, ttlSeconds: 60, bind: () => bindingText(binding) }).mint(
        { id: crypto.randomUUID(), shown },
        {} as never,
      );
    const send = async (binding: Binding) => formCall(b, "remove_member", { email: a.email }, { requestState: await seal(binding), inputResponses: typed(a.email) });

    expectRefused(await send({ ...right, tenant: { ...right.tenant, orgId: a.orgId } }));
    expectRefused(await send({ ...right, tenant: { ...right.tenant, userId: a.admin.claims.sub as string } }));
    expectRefused(await send({ ...right, tenant: { ...right.tenant, clientId: "another-app" } }));
    expectRefused(await send({ ...right, tool: "invite_member" }));
    expectRefused(await send({ ...right, channel: "token" }));
    expect(await inB()).toBe(true);
    // The control: with every part right the same steps go through.
    expect((await send(right)).structuredContent).toMatchObject({ status: "removed" });
    expect(await inB()).toBe(false);
  });
});

describe("a confirmation works once", () => {
  const newcomer = () => `${crypto.randomUUID()}@example.com`;

  it("for a form", async () => {
    const admin = await signUpAndConnect("Once, form");
    const email = newcomer();
    const { requestState } = await formCall(admin, "invite_member", { email });
    const send = () => formCall(admin, "invite_member", { email }, { requestState, inputResponses: typed(email) });
    expect((await send()).structuredContent?.accept_url).toBeTypeOf("string");
    expectRefused(await send(), /already used/);
  });

  it("for a token, even when the same call arrives five times at once", async () => {
    const admin = await signUpAndConnect("Once, token");
    const email = newcomer();
    const token = tokenIn(await plainCall(admin, "invite_member", { email }));
    const results = await Promise.all(Array.from({ length: 5 }, () => plainCall(admin, "invite_member", { email, confirmation_token: token })));
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    for (const r of results.filter((x) => x.isError)) expectRefused(r, /already used/);
  });
});

describe("an app that can't show forms: two calls", () => {
  it("gets a summary and a token first, and acts on the second call", async () => {
    const t = await team();
    const first = await plainCall(t.admin, "remove_member", { email: t.email });
    const { summary, expires_at } = first.structuredContent!.confirmation as { summary: string; expires_at: string };
    expect(summary).toContain(t.email);
    expect(first.content[0]!.text).toMatch(/^NOT DONE YET\./);
    expect(first.content[0]!.text).toContain(tokenIn(first));
    expect(Date.parse(expires_at)).toBeGreaterThan(Date.now());
    expect(await stillThere(t)).toBe(true);
    expect((await plainCall(t.admin, "remove_member", { email: t.email, confirmation_token: tokenIn(first) })).structuredContent).toMatchObject({ status: "removed" });
    expect(await stillThere(t)).toBe(false);
  });

  it("refuses a token that is made up, expired or for other arguments, and the old confirmed: true", async () => {
    const t = await team();
    const token = tokenIn(await plainCall(t.admin, "remove_member", { email: t.email }));
    expectRefused(await plainCall(t.admin, "remove_member", { email: t.email, confirmation_token: "v1.made.up" }));
    expectRefused(await plainCall(t.admin, "invite_member", { email: t.email.replace("@", "+x@"), confirmation_token: token }));
    expect((await plainCall(t.admin, "remove_member", { email: t.email, confirmed: true })).structuredContent?.status).not.toBe("removed");
    later(CONFIRMATION_SECONDS + 5);
    expectRefused(await plainCall(t.admin, "remove_member", { email: t.email, confirmation_token: token }), /expired/);
    vi.restoreAllMocks();
    expect(await stillThere(t)).toBe(true);
  });
});

describe("what was shown must still be true", () => {
  let who: SignedIn;
  let customer: string;
  let products: { name: string }[];
  beforeAll(async () => {
    who = await signUpAndConnect("Draft confirmer");
    await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, who.claims.org_id as string));
    const form = (await plainCall(who, "start_order", {})).structuredContent as { customers: { email: string }[]; products: { name: string }[] };
    customer = form.customers[0]!.email;
    products = form.products;
  });

  it("asks again when the draft changed after the form was shown, then clears what was confirmed", async () => {
    await plainCall(who, "add_to_draft", { customer, lines: [{ product: products[0]!.name, quantity: 1 }] });
    const first = await formCall(who, "clear_draft", {});
    await plainCall(who, "add_to_draft", { lines: [{ product: products[1]!.name, quantity: 7 }] });
    const again = await formCall(who, "clear_draft", {}, { requestState: first.requestState, inputResponses: typed("CLEAR") });
    expect(again.resultType).toBe("input_required");
    expect(again.inputRequests!.confirm.params.message).toMatch(/Something changed since you were asked/);
    expect(again.inputRequests!.confirm.params.message).toContain(`7 x ${products[1]!.name}`);
    const done = await formCall(who, "clear_draft", {}, { requestState: again.requestState, inputResponses: typed("clear") });
    expect(done.structuredContent).toMatchObject({ cleared: true });
  });

  it("doesn't ask about an empty draft", async () => {
    expect((await formCall(who, "clear_draft", {})).structuredContent).toMatchObject({ cleared: true });
  });

  it("previews an order for the order form without opening another form, and saves it only through one", async () => {
    const args = { customer, lines: [{ product: products[0]!.name, quantity: 2 }] };
    const preview = await formCall(who, "create_order", { ...args, preview_only: true });
    expect(preview.structuredContent).toMatchObject({ status: "preview", order_id: null });
    expect(preview.structuredContent!.confirmation).toBeUndefined();
    const asked = await formCall(who, "create_order", args);
    expect(asked.inputRequests!.confirm.params.message).toMatch(/Save an order for[\s\S]*type SAVE/);
    const saved = await formCall(who, "create_order", args, { requestState: asked.requestState, inputResponses: typed("SAVE") });
    expect(saved.structuredContent).toMatchObject({ status: "created" });
    // Sent again, as a retry after a lost reply would be: still one order.
    expectRefused(await formCall(who, "create_order", args, { requestState: asked.requestState, inputResponses: typed("SAVE") }), /already used/);
  });
});

describe("which tools ask", () => {
  const ASK = [
    "add_policy_document", "approve_report", "bulk_import_orders", "clear_draft", "create_order",
    "invite_member", "remove_member", "submit_draft", "update_company_playbook", "update_company_settings",
  ];

  it("is exactly these, and includes every tool marked destructive", async () => {
    const reply = await rpc<{ tools: { name: string; annotations: { destructiveHint?: boolean }; inputSchema: { properties?: Record<string, unknown> } }[] }>("tools/list", {});
    const tools = reply.result!.tools;
    expect(tools.filter((x) => x.inputSchema.properties?.confirmation_token).map((x) => x.name).sort()).toEqual(ASK);
    for (const tool of tools.filter((x) => x.annotations.destructiveHint)) expect(ASK).toContain(tool.name);
    // The model's own yes is gone everywhere.
    expect(tools.filter((x) => x.inputSchema.properties?.confirmed)).toEqual([]);
  });
});
