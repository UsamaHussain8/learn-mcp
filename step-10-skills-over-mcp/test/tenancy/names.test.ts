import { describe, expect, it } from "vitest";
import { readTenantEnvelope, tenantEnvelope, tenantKey, tenantObjectName } from "../../src/tenant/names";
import type { Tenant } from "../../src/tenant/tenant";

// Unit tests for the tenant-scoped name helpers (src/tenant/names.ts). Every
// later step builds KV keys, Durable Object names and background messages with
// these, so a mistake here would leak across companies everywhere at once.

const a: Tenant = { orgId: "orgA1234", userId: "userA123", role: "admin", tier: "shared", database: "HYPERDRIVE", clientId: "claude", requestId: "req-a" };
const b: Tenant = { ...a, orgId: "orgB5678", requestId: "req-b" };

describe("tenantKey", () => {
  it("puts the company first: org:<orgId>:<parts>", () => {
    expect(tenantKey(a, "settings")).toBe("org:orgA1234:settings");
    expect(tenantKey(a, "cache", "sales-summary", "2026.12")).toBe("org:orgA1234:cache:sales-summary:2026.12");
  });

  it("gives two companies different keys for the same parts", () => {
    expect(tenantKey(a, "settings")).not.toBe(tenantKey(b, "settings"));
  });

  it("refuses a part that could change which company or key it names", () => {
    // A ":" would let ("a:b") and ("a", "b") collide, or smuggle in another
    // company's prefix; an empty part or odd characters are refused too.
    for (const bad of ["", "a:b", "org:orgB5678:settings", "../x", "has space", "x".repeat(129)]) {
      expect(() => tenantKey(a, bad), JSON.stringify(bad)).toThrow();
    }
  });

  it("refuses a malformed company ID instead of building a key for it", () => {
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
    expect(() => tenantKey({ orgId: "orgA:orgB" }, "settings")).toThrow();
  });

  it("needs at least one part, so nothing is written at the bare company prefix", () => {
    // The type already forbids it; this guards callers that spread an empty array.
    const none: string[] = [];
    expect(() => tenantKey(a, ...(none as [string, ...string[]]))).toThrow();
  });
});

describe("tenantObjectName", () => {
  it("names one object per person per company by default", () => {
    expect(tenantObjectName(a)).toBe("org:orgA1234:user:userA123");
  });

  it("names one object per company when asked", () => {
    expect(tenantObjectName(a, "company")).toBe("org:orgA1234");
  });

  it("gives the same person in two companies two different objects", () => {
    expect(tenantObjectName(a)).not.toBe(tenantObjectName(b));
    expect(tenantObjectName(a, "company")).not.toBe(tenantObjectName(b, "company"));
  });

  it("refuses malformed IDs", () => {
    expect(() => tenantObjectName({ orgId: "orgA1234", userId: "" })).toThrow();
    expect(() => tenantObjectName({ orgId: "orgA1234", userId: "u:1" })).toThrow();
    expect(() => tenantObjectName({ orgId: "", userId: "userA123" }, "company")).toThrow();
  });
});

describe("TenantEnvelope", () => {
  it("carries only the company, the user and the request ID", () => {
    const envelope = tenantEnvelope(a);
    expect(envelope).toEqual({ orgId: "orgA1234", userId: "userA123", requestId: "req-a" });
    // Never the role, the tier or the app: those can change before the work
    // runs, so the handler re-checks them from the database instead.
    expect(Object.keys(envelope).sort()).toEqual(["orgId", "requestId", "userId"]);
  });

  it("survives a round trip through JSON, as a queue message would", () => {
    const sent = JSON.stringify({ envelope: tenantEnvelope(a), job: "import" });
    expect(readTenantEnvelope((JSON.parse(sent) as { envelope: unknown }).envelope)).toEqual(tenantEnvelope(a));
  });

  it("lets a consumer reject a missing or malformed envelope instead of guessing a company", () => {
    for (const bad of [undefined, null, {}, { orgId: "orgA1234", userId: "userA123" }, { orgId: "a:b", userId: "userA123", requestId: "r" }, "org:orgA1234"]) {
      expect(readTenantEnvelope(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("drops anything extra a sender adds, such as a role", () => {
    expect(readTenantEnvelope({ ...tenantEnvelope(a), role: "admin" })).toEqual(tenantEnvelope(a));
  });
});
