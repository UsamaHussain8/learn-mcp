import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { callTool, rpc } from "./mcp";
import { signUpAndConnect } from "./oauth";

describe("each user sees only their own notes", () => {
  it("keeps one user's note away from another user", async () => {
    const ayesha = await signUpAndConnect("Ayesha");
    const bilal = await signUpAndConnect("Bilal");

    const created = await callTool("create_note", { title: "Ayesha's supplier", body: "Private terms." }, 1, ayesha.accessToken);
    const id = created.result.structuredContent?.id as string;

    // Stored under Ayesha's company and user.
    const key = `org:${ayesha.claims.org_id}:user:${ayesha.claims.sub}:note:${id}`;
    expect(await env.NOTES.get(key)).not.toBeNull();

    // Bilal knows the id but can't read, list, attach or delete the note.
    const read = await callTool("get_note", { id }, 2, bilal.accessToken);
    expect(read.result.isError).toBe(true);
    expect(read.result.content[0]!.text).toContain("No note has id");

    const listed = await callTool("list_notes", {}, 3, bilal.accessToken);
    expect(listed.result.structuredContent?.notes).toEqual([]);

    const resource = await rpc("resources/read", { uri: `note://${id}` }, 4, bilal.accessToken);
    expect(resource.error).toBeDefined();

    const deleted = await callTool("delete_note", { id }, 5, bilal.accessToken);
    expect(deleted.result.isError).toBe(true);

    // Ayesha still has it.
    const own = await callTool("get_note", { id }, 6, ayesha.accessToken);
    expect(own.result.structuredContent?.body).toBe("Private terms.");
  });
});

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
