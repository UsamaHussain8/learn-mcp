import { describe, expect, it } from "vitest";
import { ORIGIN, signUpAndConnect } from "./oauth";

describe("OAuth sign-in end to end", () => {
  it("issues an access token bound to /mcp with the user's company in org_id", async () => {
    const { claims, refreshToken } = await signUpAndConnect("Bilal");
    expect(refreshToken).toBeTruthy();
    expect(claims.iss).toBe(`${ORIGIN}/api/auth`);
    expect([claims.aud].flat()).toContain(`${ORIGIN}/mcp`);
    expect(typeof claims.org_id).toBe("string");
  });
});
