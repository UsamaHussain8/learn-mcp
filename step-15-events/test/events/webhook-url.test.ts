import { describe, expect, it, vi } from "vitest";
import { sendWebhook } from "../../src/events/webhook-send";
import { checkWebhookUrl, isPublicAddress } from "../../src/events/webhook-url";

const PUBLIC = async () => ["172.66.147.243", "2606:4700::6812:1a78"];

describe("isPublicAddress", () => {
  it.each(["1.1.1.1", "172.15.0.1", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "2001:4860:4860::8888"])("allows %s", (ip) => {
    expect(isPublicAddress(ip)).toBe(true);
  });

  it.each([
    "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "198.18.0.1", "224.0.0.1", "255.255.255.255",
    "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "ff02::1", "::ffff:10.0.0.1", "::ffff:8.8.8.8", "64:ff9b::a00:1", "2001:db8::1", "2002:a00:1::", "2001::1",
    "", "not-an-ip", "1.2.3", "1.2.3.4.5", "1:2:3", "2606::1::1",
  ])("refuses %s", (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });
});

describe("checkWebhookUrl", () => {
  it("allows an https address on a public host", async () => {
    expect(await checkWebhookUrl("https://hooks.stockroom-client.com/in?x=1", { resolve: PUBLIC })).toEqual({ ok: true });
  });

  it.each([
    ["plain http", "http://hooks.stockroom-client.com/"],
    ["another scheme", "ftp://hooks.stockroom-client.com/"],
    ["not a URL", "hooks"],
    ["a password in the URL", "https://user:pw@hooks.stockroom-client.com/"],
    ["another port", "https://hooks.stockroom-client.com:8443/"],
    ["localhost", "https://localhost/"],
    ["localhost with a dot", "https://localhost./"],
    ["a name under localhost", "https://a.localhost/"],
    ["an internal name", "https://metadata.google.internal/"],
    ["a name with no dot", "https://intranet/"],
    ["a private IPv4 address", "https://10.0.0.5/"],
    ["cloud metadata", "https://169.254.169.254/latest/meta-data"],
    ["127.0.0.1 written in hex", "https://0x7f.1/"],
    ["127.0.0.1 written as one number", "https://2130706433/"],
    ["loopback IPv6", "https://[::1]/"],
    ["a private IPv4 address inside IPv6", "https://[::ffff:10.0.0.1]/"],
    ["this server itself", "https://own.stockroom-client.com/mcp"],
  ])("refuses %s without looking anything up", async (_what, url) => {
    const resolve = vi.fn(PUBLIC);
    expect(await checkWebhookUrl(url, { resolve, ownHost: "own.stockroom-client.com" })).toMatchObject({ ok: false, kind: "blocked" });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("refuses a public-looking name that points at a private address, even when only one of its addresses is", async () => {
    const resolve = async () => ["172.66.147.243", "10.0.0.5"];
    expect(await checkWebhookUrl("https://hooks.stockroom-client.com/", { resolve })).toMatchObject({ ok: false, kind: "blocked" });
  });

  it("treats a failed lookup as something to try again, not as allowed", async () => {
    const down = async () => { throw new Error("down"); };
    expect(await checkWebhookUrl("https://hooks.stockroom-client.com/", { resolve: down })).toMatchObject({ ok: false, kind: "unresolved" });
    expect(await checkWebhookUrl("https://hooks.stockroom-client.com/", { resolve: async () => [] })).toMatchObject({ ok: false, kind: "unresolved" });
  });
});

describe("sendWebhook", () => {
  const request = { url: "https://hooks.stockroom-client.com/in", headers: {}, body: "{}", trusted: false, signal: new AbortController().signal };

  it("never follows a redirect: it reports the 302 and calls nothing else", async () => {
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 302, headers: { Location: "https://10.0.0.5/" } }));
    try {
      expect(await sendWebhook(request, PUBLIC)).toEqual({ outcome: { status: 302, body: "" } });
      expect(fetched).toHaveBeenCalledTimes(1);
      expect(fetched.mock.calls[0]![1]).toMatchObject({ method: "POST", redirect: "manual" });
    } finally {
      fetched.mockRestore();
    }
  });

  it("sends nothing to an address that isn't allowed, and says no more than that it couldn't connect", async () => {
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("secret"));
    try {
      expect(await sendWebhook(request, async () => ["10.0.0.5"])).toEqual({ outcome: { error: "connection_refused" }, blocked: expect.any(String) });
      expect(fetched).not.toHaveBeenCalled();
    } finally {
      fetched.mockRestore();
    }
  });

  it("reads only the start of a long answer", async () => {
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new ReadableStream({ pull: (c) => c.enqueue(new TextEncoder().encode("x".repeat(1024))) })));
    try {
      const { outcome } = await sendWebhook(request, PUBLIC);
      expect("body" in outcome && outcome.body.length).toBe(4096);
    } finally {
      fetched.mockRestore();
    }
  });
});
