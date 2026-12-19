import { describe, expect, it } from "vitest";
import { WIDGET_URIS } from "../src/widgets/resources";
import { rpc } from "./mcp";

type Resource = { uri: string; name: string; mimeType?: string };
type Contents = { uri: string; mimeType?: string; text?: string };

// The MCP Apps mime type, written out so the test checks the value a host
// sees rather than trusting the SDK's constant.
const MCP_APP_MIME = "text/html;profile=mcp-app";
// Each widget is one self-contained file. Keep it small enough to load fast in
// the host's iframe: well under a megabyte.
const MAX_BYTES = 600 * 1024;

describe("widget resources", () => {
  it("lists the three widgets as MCP Apps resources", async () => {
    const reply = await rpc<{ resources: Resource[] }>("resources/list", {});
    const widgets = (reply.result?.resources ?? []).filter((r) => r.uri.startsWith("ui://"));
    expect(widgets.map((r) => r.uri).sort()).toEqual(Object.values(WIDGET_URIS).sort());
    for (const widget of widgets) expect(widget.mimeType).toBe(MCP_APP_MIME);
  });

  for (const uri of Object.values(WIDGET_URIS)) {
    it(`serves ${uri} as one self-contained HTML file under 600 KB`, async () => {
      const reply = await rpc<{ contents: Contents[] }>("resources/read", { uri });
      const [content] = reply.result?.contents ?? [];
      expect(content?.mimeType).toBe(MCP_APP_MIME);
      const html = content?.text ?? "";
      expect(html).toMatch(/<div id="root">/);
      // Nothing loaded from elsewhere: the iframe's sandbox would block it.
      expect(html).not.toMatch(/<script[^>]+\bsrc=/i);
      expect(html).not.toMatch(/<link[^>]+rel=["']?stylesheet/i);
      expect(new TextEncoder().encode(html).byteLength).toBeLessThan(MAX_BYTES);
    });
  }
});
