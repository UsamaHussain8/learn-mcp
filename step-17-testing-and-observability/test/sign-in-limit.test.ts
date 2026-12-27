import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { fromSomewhere, ORIGIN } from "./oauth";

// Password guessing (SECURITY.md, risk 4): the sign-in library's own limit was
// off on the deployed server, so src/auth/options.ts turns it on.

const tryPassword = (from: Record<string, string>, extra: Record<string, string> = {}) =>
  SELF.fetch(`${ORIGIN}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, ...from, ...extra },
    body: JSON.stringify({ email: "victim@example.com", password: `guess-${crypto.randomUUID()}` }),
  });

describe("password guessing", () => {
  it("stops after five tries a minute from one address, whatever the caller claims its address is", async () => {
    const attacker = fromSomewhere();
    for (let i = 0; i < 5; i++) expect((await tryPassword(attacker)).status, `try ${i + 1}`).toBe(401);
    const refused = await tryPassword(attacker);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("X-Retry-After"))).toBeGreaterThan(0);
    expect((await tryPassword(attacker, { "X-Forwarded-For": "8.8.8.8" })).status).toBe(429);
    // Someone else, somewhere else, can still sign in.
    expect((await tryPassword(fromSomewhere())).status).toBe(401);
  });

  it("holds when the tries come all at once", async () => {
    const attacker = fromSomewhere();
    const statuses = (await Promise.all(Array.from({ length: 12 }, () => tryPassword(attacker)))).map((r) => r.status);
    expect(statuses.filter((s) => s === 401)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(7);
  });

  it("limits sign-up too", async () => {
    const from = fromSomewhere();
    const signUp = () =>
      SELF.fetch(`${ORIGIN}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, ...from },
        body: JSON.stringify({ name: "Someone", email: `${crypto.randomUUID()}@example.com`, password: "correct horse battery staple" }),
      });
    for (let i = 0; i < 5; i++) expect((await signUp()).status).toBe(200);
    expect((await signUp()).status).toBe(429);
  });
});
