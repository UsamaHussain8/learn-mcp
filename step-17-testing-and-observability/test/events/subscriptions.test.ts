import { env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MAX_SUBSCRIPTIONS } from "../../src/state/user-state";
import { userStateFor } from "../../src/state/user-state-stub";
import { modernRpc } from "../mcp";
import { company, demote, type Person, saveOrder, SECRET, subscribe } from "./helpers";

// events/* through the real /mcp endpoint. Only the internet is a stand-in:
// DNS answers and the receiver's replies come from fakeInternet.

let a: Person;
let b: Person;
beforeAll(async () => {
  a = await company("Events A");
  b = await company("Events B");
});
afterEach(() => vi.restoreAllMocks());

const URL_A = "https://hooks.stockroom-client.com/a";
type Poll = { events: { eventId: string; name: string; data: Record<string, unknown>; cursor: string }[]; cursor: string; truncated?: boolean; nextPollMs?: number };

/** Answers DNS lookups with `address`, and echoes the challenge when `echo` is true. Returns the POSTed bodies. */
function fakeInternet({ address = "172.66.147.243", echo = true } = {}) {
  const posts: { url: string; body: Record<string, unknown> }[] = [];
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://cloudflare-dns.com/")) {
      return Response.json({ Answer: url.includes("type=AAAA") ? [] : [{ type: 1, data: address }] });
    }
    if (!url.startsWith("https://hooks.")) return real(input, init);
    const body = JSON.parse(String(init!.body)) as Record<string, unknown>;
    posts.push({ url, body });
    return Response.json(echo ? { challenge: body.challenge } : {});
  });
  return posts;
}

const sub = (extra: Record<string, unknown> = {}, url = URL_A) => ({ name: "order.created", arguments: {}, cursor: null, delivery: { mode: "webhook", url, secret: SECRET }, ...extra });

describe("discovery", () => {
  it("offers both events by poll and webhook, not push", async () => {
    const found = await modernRpc<{ capabilities: Record<string, unknown> & { extensions: Record<string, unknown> } }>("server/discover", {}, a.accessToken);
    expect(found.result!.capabilities.events).toEqual({});
    expect(found.result!.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/events"]);
    const list = await modernRpc<{ events: { name: string; delivery: string[] }[] }>("events/list", {}, a.accessToken);
    expect(list.result!.events.map((e) => [e.name, [...e.delivery].sort()])).toEqual([
      ["order.created", ["poll", "webhook"]],
      ["sales.threshold_reached", ["poll", "webhook"]],
    ]);
  });
});

describe("events/poll", () => {
  it("returns only what came after the cursor, and only the caller's own company's events", async () => {
    const poll = async (p: Person, cursor: string | null) => (await modernRpc<Poll>("events/poll", { name: "order.created", arguments: {}, cursor }, p.accessToken)).result!;
    const start = await poll(a, null);
    expect(start.events).toEqual([]);
    const order = await saveOrder(a);
    await saveOrder(b);
    const next = await poll(a, start.cursor);
    expect(next.events.map((e) => e.data.order_id)).toEqual([order.order_id]);
    expect((await poll(a, next.cursor)).events).toEqual([]);
    // Asking again with the same cursor gives the same event with the same ID.
    expect((await poll(a, start.cursor)).events[0]!.eventId).toBe(next.events[0]!.eventId);
    // B replaying A's cursor sees B's event, never A's.
    const theirs = await poll(b, start.cursor);
    expect(theirs.events.map((e) => e.eventId)).not.toContain(next.events[0]!.eventId);
  });
});

describe("events/subscribe", () => {
  it("saves a subscription only after the address echoes the challenge, in the caller's own object", async () => {
    const posts = fakeInternet();
    const reply = await modernRpc<{ id: string; refreshBefore: string }>("events/subscribe", sub(), a.accessToken);
    expect(reply.error).toBeUndefined();
    expect(posts.map((p) => p.body.type)).toEqual(["verification"]);
    expect(await userStateFor(a).listSubscriptions()).toEqual([{ id: reply.result!.id, name: "order.created" }]);
    expect(await userStateFor(b).listSubscriptions()).toEqual([]);

    const same = { name: "order.created", arguments: {}, delivery: { url: URL_A } };
    // B can't end A's subscription, even knowing its address.
    expect((await modernRpc("events/unsubscribe", same, b.accessToken)).error).toBeDefined();
    expect(await userStateFor(a).listSubscriptions()).toHaveLength(1);
    expect((await modernRpc("events/unsubscribe", same, a.accessToken)).error).toBeUndefined();
    expect(await userStateFor(a).listSubscriptions()).toEqual([]);
  });

  it("saves nothing when the address doesn't echo, is private or isn't https", async () => {
    fakeInternet({ echo: false });
    expect((await modernRpc("events/subscribe", sub(), b.accessToken)).error?.code).toBe(-32027);
    vi.restoreAllMocks();

    const posts = fakeInternet({ address: "10.0.0.5" });
    const reply = await modernRpc("events/subscribe", sub(), b.accessToken);
    expect(reply.error).toMatchObject({ code: -32027, data: { reason: "connection_refused" } });
    expect((await modernRpc("events/subscribe", sub({}, "http://hooks.stockroom-client.com/a"), b.accessToken)).error?.code).toBe(-32602);
    expect(posts).toEqual([]);
    expect(await userStateFor(b).listSubscriptions()).toEqual([]);
  });

  it("is refused for a member, whatever the address, before anything is sent to it", async () => {
    const m = await company("Webhook member company");
    await demote(m.orgId, m.userId);
    const posts = fakeInternet();
    const reply = await modernRpc("events/subscribe", sub(), m.accessToken);
    expect(reply.error?.message).toContain("Only company admins");
    expect(posts).toEqual([]);
    expect(await userStateFor(m).listSubscriptions()).toEqual([]);
    // Asking what is new stays open to every member: that answer goes to them.
    expect((await modernRpc("events/poll", { name: "order.created", arguments: {}, cursor: null }, m.accessToken)).error).toBeUndefined();
  });

  it("allows a limited number per person, and counts against the write rate limit", async () => {
    const c = await company("Limits company");
    fakeInternet();
    for (let i = 0; i < MAX_SUBSCRIPTIONS; i++) await subscribe(c, `https://hooks.stockroom-client.com/${i}`);
    expect((await modernRpc("events/subscribe", sub(), c.accessToken)).error?.code).toBe(-32025);
    expect(await userStateFor(c).listSubscriptions()).toHaveLength(MAX_SUBSCRIPTIONS);

    const d = await company("Rate company");
    const limit = Number(env.WRITE_CALLS_PER_MINUTE);
    for (let i = 0; i < limit; i++) await userStateFor(d).takeSlot("write", limit);
    expect((await modernRpc("events/subscribe", sub(), d.accessToken)).error?.code).toBe(-32025);
  });

  it("replays through the queue what a returning client missed", async () => {
    const c = await company("Returning company");
    await saveOrder(c);
    fakeInternet();
    const send = vi.spyOn(env.EVENTS, "sendBatch");
    const reply = await modernRpc<{ cursor: string }>("events/subscribe", sub({ cursor: "0" }), c.accessToken);
    expect(reply.result!.cursor).toBe("1");
    expect([...send.mock.calls[0]![0]].map((m) => m.body)).toMatchObject([{ kind: "deliver", subscriber: c.userId, tenant: { orgId: c.orgId } }]);
  });
});
