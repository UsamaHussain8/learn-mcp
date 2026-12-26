import { describe, expect, it } from "vitest";
import { rpc } from "./mcp";

describe("stateless /mcp", () => {
  it("keeps 20 concurrent requests apart", async () => {
    // Fire all 20 at once, so they overlap inside the same Worker isolate.
    const replies = await Promise.all(
      Array.from({ length: 20 }, (_, i) => rpc<{ tools: { name: string }[] }>("tools/list", {}, i + 1)),
    );

    replies.forEach((reply, i) => {
      // Each reply matches its own request id and carries a whole answer.
      expect(reply.id).toBe(i + 1);
      expect(reply.result?.tools.map((t) => t.name)).toContain("list_company_members");
    });
  });
});
