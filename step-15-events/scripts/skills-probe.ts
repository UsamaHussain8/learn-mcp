// Asks the deployed server for its skills the way a 2026-07-28 client would,
// for when a chat client doesn't support the Skills extension yet.
//
//   $env:MCP_TOKEN = "<access token>"; node scripts/skills-probe.ts
//   (optional) $env:MCP_URL = "https://learn-mcp-step-15.<you>.workers.dev/mcp"
//
// It prints each skill's URI, name, version and digest, then the company
// playbook's data section, so you can run it once per company and compare.
// It never prints the token. Get one by signing in with the MCP Inspector.

const url = process.env.MCP_URL ?? "https://learn-mcp-step-15.usamahussain2.workers.dev/mcp";
const token = process.env.MCP_TOKEN;
if (!token) throw new Error("Set MCP_TOKEN to an access token for this server first.");

const VERSION = "2026-07-28";
const PLAYBOOK = "skill://stockroom/company-playbook/SKILL.md";

// One JSON-RPC request with the headers and _meta envelope 2026-07-28 needs:
// without Mcp-Method (and Mcp-Name for a URI) the SDK answers -32020.
async function call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`,
    "MCP-Protocol-Version": VERSION,
    "Mcp-Method": method,
  };
  if (typeof params.uri === "string") headers["Mcp-Name"] = params.uri;
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": VERSION,
    "io.modelcontextprotocol/clientInfo": { name: "skills-probe", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } }),
  });
  const raw = await response.text();
  if (response.status === 401) throw new Error("401: the token is missing, expired or for another server. Sign in again.");
  const json = raw.trimStart().startsWith("{") ? raw : raw.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
  const reply = JSON.parse(json) as { result?: Record<string, unknown>; error?: { code: number; message: string } };
  if (reply.error) throw new Error(`${method}: ${reply.error.code} ${reply.error.message}`);
  return reply.result!;
}

type Skill = { uri: string; frontmatter: { name: string; metadata?: { version?: string } }; resources: { uri: string; digest: string; size: number }[] };

const list = (await call("skills/list")) as { skills: Skill[]; cacheScope?: string; ttlMs?: number };
console.log(`skills/list: ${list.skills.length} skill(s), cacheScope ${list.cacheScope}, ttlMs ${list.ttlMs}`);
for (const s of list.skills) {
  const file = s.resources.find((r) => r.uri === s.uri);
  console.log(`- ${s.frontmatter.name} v${s.frontmatter.metadata?.version ?? "?"}  ${s.uri}\n  ${file?.digest}  (${file?.size} bytes)`);
}

const read = (await call("resources/read", { uri: PLAYBOOK })) as { contents: { text?: string }[] };
const text = read.contents[0]?.text ?? "";
const data = text.indexOf("## Company data");
console.log(`\ncompany-playbook, as this user's company sees it:\n${data >= 0 ? text.slice(data) : "(no data section found)"}`);

// A module, so top-level await is allowed.
export {};
