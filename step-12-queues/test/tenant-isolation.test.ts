import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { callTool } from "./mcp";
import { signUpAndConnect } from "./oauth";

describe("list_company_members", () => {
  it("lists the company for an admin", async () => {
    const admin = await signUpAndConnect("Admin");
    const reply = await callTool("list_company_members", {}, 1, admin.accessToken);
    expect(reply.result.isError).toBeFalsy();
    const members = reply.result.structuredContent?.members as { userId: string; role: string }[];
    expect(members).toEqual([expect.objectContaining({ userId: admin.claims.sub, role: "admin" })]);
  });

  it("refuses a member with a 403-style error", async () => {
    const user = await signUpAndConnect("Member");
    // Demote them: the role is read on every request, so the same token now acts as a member.
    await env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ?').bind("member", user.claims.sub).run();

    const reply = await callTool("list_company_members", {}, 1, user.accessToken);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toMatch(/^403 Forbidden/);
    expect(reply.result.structuredContent).toBeUndefined();
  });
});
