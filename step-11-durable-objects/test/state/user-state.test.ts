import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { UserState } from "../../src/state/user-state";
import { userStateFor } from "../../src/state/user-state-stub";
import { tenantObjectName } from "../../src/tenant/names";
import type { Tenant } from "../../src/tenant/tenant";

// UserState is per person per company. The dangerous case is the same user ID
// in two companies (one person who belongs to both, or two IDs that collide):
// if the object were named by the user alone, their drafts and rate limits
// would cross companies.

const sameUser = "user-shared-1";
const inA: Tenant = { orgId: "orgA1234", userId: sameUser, role: "admin", tier: "shared", database: "HYPERDRIVE", clientId: "claude", requestId: "req-a" };
const inB: Tenant = { ...inA, orgId: "orgB5678", role: "member", tier: "dedicated", database: "HYPERDRIVE_DEDICATED_1", requestId: "req-b" };

describe("UserState naming", () => {
  it("gives the same user ID in two companies two different objects", async () => {
    const a = userStateFor(inA);
    const b = userStateFor(inB);
    expect(a.id.equals(b.id)).toBe(false);

    // Each object knows the name it was created under: company first.
    expect((await a.describe()).name).toBe(`org:orgA1234:user:${sameUser}`);
    expect((await b.describe()).name).toBe(`org:orgB5678:user:${sameUser}`);
  });

  it("never lets one company's object see the other's storage", async () => {
    // Write a marker straight into company A's object...
    await runInDurableObject(userStateFor(inA), async (_instance: UserState, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('marker', 'company A only')");
    });

    // ...company A's object has it, company B's object for the same user ID doesn't.
    const readMarker = (tenant: Tenant) =>
      runInDurableObject(userStateFor(tenant), async (_instance: UserState, state) =>
        state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'marker'").toArray(),
      );
    expect(await readMarker(inA)).toEqual([{ value: "company A only" }]);
    expect(await readMarker(inB)).toEqual([]);
  });

  it("reaches the same object on every request for the same person and company", async () => {
    // A new request has a new requestId, and the role may have changed since:
    // neither is part of the name, so the person's state is still there.
    const later: Tenant = { ...inA, role: "member", requestId: "req-a-later", clientId: "chatgpt" };
    expect(userStateFor(later).id.equals(userStateFor(inA).id)).toBe(true);
    expect(tenantObjectName(later)).toBe(tenantObjectName(inA));
  });

  it("refuses an ID that could smuggle in another company's name", () => {
    // "orgA:user:x" as a user ID would otherwise build a name inside company A.
    expect(() => userStateFor({ orgId: "orgB5678", userId: "orgA1234:user:x" })).toThrow();
    expect(() => userStateFor({ orgId: "orgA1234:user:x", userId: sameUser })).toThrow();
  });
});
