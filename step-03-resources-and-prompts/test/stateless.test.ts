import { describe, expect, it } from "vitest";
import { callTool } from "./mcp";

describe("stateless /mcp", () => {
  it("keeps 20 concurrent create_note calls apart", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Customer ${i + 1}`);

    // Fire all 20 at once, so they overlap inside the same Worker isolate.
    const replies = await Promise.all(
      titles.map((title, i) => callTool("create_note", { title, body: `Body ${i + 1}` }, i + 1)),
    );

    replies.forEach((reply, i) => {
      // Each reply matches its own request id and carries exactly its own note.
      expect(reply.id).toBe(i + 1);
      expect(reply.result.structuredContent?.title).toBe(titles[i]);
      expect(reply.result.structuredContent?.body).toBe(`Body ${i + 1}`);
    });
  });
});
