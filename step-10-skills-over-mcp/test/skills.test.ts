import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import monthlySalesReviewMd from "../src/skills/monthly-sales-review/SKILL.md?raw";
import { SKILLS_BASE_URI } from "../src/skills/source";
import { WIDGET_URIS } from "../src/widgets/resources";
import { modernRpc, rpc } from "./mcp";
import { signUpAndConnect } from "./oauth";

// Skills over MCP (step 10): the shared monthly-sales-review skill, served by
// the SDK's skills extension from our SkillSource (src/skills/source.ts).

const SKILL_URI = `${SKILLS_BASE_URI}monthly-sales-review/SKILL.md`;
const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";

type SkillFile = { uri: string; digest: string; size: number };
type Skill = { uri: string; frontmatter: Record<string, unknown>; resources: SkillFile[] | "dynamic" };
type ListSkills = { skills: Skill[]; ttlMs?: number; cacheScope?: string };
type GetSkill = { skill: Skill; ttlMs?: number; cacheScope?: string };
type ReadResource = { contents: { uri: string; mimeType?: string; text?: string }[]; ttlMs?: number; cacheScope?: string };

async function sha256Hex(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// The entry every caller should get for the shared skill, worked out here from
// the bundled bytes, not from the SDK.
async function expectMonthlySalesReview(skill: Skill | undefined): Promise<void> {
  expect(skill?.uri).toBe(SKILL_URI);
  expect(skill?.frontmatter.name).toBe("monthly-sales-review");
  expect(String(skill?.frontmatter.description)).toMatch(/monthly or period sales review/);
  expect(skill?.frontmatter.metadata).toEqual({ version: "3" });
  expect(skill?.resources).toEqual([
    {
      uri: SKILL_URI,
      digest: `sha256:${await sha256Hex(monthlySalesReviewMd)}`,
      size: new TextEncoder().encode(monthlySalesReviewMd).byteLength,
    },
  ]);
}

describe("Skills over MCP: monthly-sales-review", () => {
  it("declares the skills extension and points to the skill in its instructions", async () => {
    const reply = await modernRpc<{ capabilities: Record<string, unknown> & { extensions?: Record<string, unknown> }; instructions?: string }>(
      "server/discover",
      {},
    );
    expect(reply.error).toBeUndefined();
    expect(reply.result?.capabilities.extensions?.[SKILLS_EXTENSION]).toBeDefined();
    expect(reply.result?.capabilities.resources).toBeDefined();
    expect(reply.result?.instructions).toContain(SKILL_URI);
  });

  it("lists the skill with its digest and size, cached privately", async () => {
    const reply = await modernRpc<ListSkills>("skills/list", {});
    expect(reply.error).toBeUndefined();
    const skill = reply.result?.skills.find((s) => s.uri === SKILL_URI);
    await expectMonthlySalesReview(skill);
    expect(reply.result?.cacheScope).toBe("private");
    expect(reply.result?.ttlMs).toBe(60_000);
  });

  it("returns the same entry from skills/get", async () => {
    const list = await modernRpc<ListSkills>("skills/list", {});
    const reply = await modernRpc<GetSkill>("skills/get", { uri: SKILL_URI });
    expect(reply.error).toBeUndefined();
    expect(reply.result?.skill).toEqual(list.result?.skills.find((s) => s.uri === SKILL_URI));
    expect(reply.result?.cacheScope).toBe("private");
  });

  it("answers skills/get for an unknown skill with -32602", async () => {
    const reply = await modernRpc<GetSkill>("skills/get", { uri: `${SKILLS_BASE_URI}no-such-skill/SKILL.md` });
    expect(reply.result).toBeUndefined();
    expect(reply.error?.code).toBe(-32602);
  });

  it("serves the SKILL.md's exact text through resources/read", async () => {
    const reply = await modernRpc<ReadResource>("resources/read", { uri: SKILL_URI });
    expect(reply.error).toBeUndefined();
    const [content] = reply.result?.contents ?? [];
    expect(content?.uri).toBe(SKILL_URI);
    expect(content?.mimeType).toBe("text/markdown");
    expect(content?.text).toBe(monthlySalesReviewMd);
    expect(reply.result?.cacheScope).toBe("private");
  });

  it("works for older clients too: skills/list and resources/read without the 2026-07-28 envelope", async () => {
    const list = await rpc<ListSkills>("skills/list", {});
    await expectMonthlySalesReview(list.result?.skills.find((s) => s.uri === SKILL_URI));
    const read = await rpc<ReadResource>("resources/read", { uri: SKILL_URI });
    expect(read.result?.contents[0]?.text).toBe(monthlySalesReviewMd);
  });

  it("lists the SKILL.md in resources/list beside the widgets", async () => {
    const reply = await rpc<{ resources: { uri: string; mimeType?: string; size?: number }[] }>("resources/list", {});
    const resources = reply.result?.resources ?? [];
    const skill = resources.find((r) => r.uri === SKILL_URI);
    expect(skill?.mimeType).toBe("text/markdown");
    expect(skill?.size).toBe(new TextEncoder().encode(monthlySalesReviewMd).byteLength);
    for (const uri of Object.values(WIDGET_URIS)) expect(resources.map((r) => r.uri)).toContain(uri);
  });

  it("gives two different companies the same shared skill", async () => {
    // Each new user gets a personal company of their own (test/oauth.ts).
    const a = await signUpAndConnect("Skills company A");
    const b = await signUpAndConnect("Skills company B");
    expect(a.claims.org_id).not.toBe(b.claims.org_id);
    const listA = await modernRpc<ListSkills>("skills/list", {}, a.accessToken);
    const listB = await modernRpc<ListSkills>("skills/list", {}, b.accessToken);
    await expectMonthlySalesReview(listA.result?.skills.find((s) => s.uri === SKILL_URI));
    expect(listB.result?.skills.find((s) => s.uri === SKILL_URI)).toEqual(listA.result?.skills.find((s) => s.uri === SKILL_URI));
  });

  it("refuses skills/list without a token", async () => {
    const response = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "skills/list", params: {} }),
    });
    expect(response.status).toBe(401);
    const body = await response.text();
    expect(body).not.toContain("monthly-sales-review");
  });
});
