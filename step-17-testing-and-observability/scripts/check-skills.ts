// Checks every skill folder in src/skills/ before it is served over MCP:
//
//   npm run check:skills
//
// - SKILL.md starts with YAML frontmatter that parses, with only the fields the
//   Agent Skills specification allows (https://agentskills.io/specification);
// - name follows the spec's rules and equals the folder name;
// - description is present and at most 1,024 characters;
// - every tool the skill names in `backticks` is registered by src/server.ts,
//   so a renamed or removed tool can't leave a skill pointing at nothing.
//
// It runs in Node with no database, because the Vitest suite needs a real
// Postgres (.dev.vars.test) even for tests that don't touch one.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SKILLS_DIR = "src/skills";
const TOOLS_DIR = "src/tools";
const SERVER = "src/server.ts";

// The top-level fields the spec allows in SKILL.md frontmatter.
const ALLOWED_FIELDS = new Set(["name", "description", "license", "compatibility", "metadata", "allowed-tools"]);

// A backticked word is treated as a tool name when it starts with one of the
// verbs our tools use. Field names such as `group_by` or `large_order_from`
// don't, so they aren't checked against the tool list.
const TOOL_VERBS = ["get", "list", "search", "create", "start", "update", "find", "describe", "answer", "add", "invite", "remove"];
const TOOL_LIKE = new RegExp(`^(${TOOL_VERBS.join("|")})_[a-z_]+$`);

type Frontmatter = Record<string, string | Record<string, string>>;

/** Parses the small YAML subset skills use: `key: value`, quoted or plain, and one level of nesting. */
export function parseFrontmatter(text: string): { data: Frontmatter; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) throw new Error("SKILL.md must start with frontmatter between two --- lines.");
  const data: Frontmatter = {};
  let parent: Record<string, string> | null = null;
  for (const [i, raw] of match[1].split(/\r?\n/).entries()) {
    if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
    const line = /^(\s*)([A-Za-z][\w-]*):(?:\s+(.*))?$/.exec(raw);
    if (!line) throw new Error(`Frontmatter line ${i + 2} is not "key: value": ${raw}`);
    const [, indent, key, rawValue] = line;
    if (indent && !parent) throw new Error(`Frontmatter line ${i + 2} is indented but has no parent key.`);
    if (rawValue === undefined || rawValue === "") {
      if (indent) throw new Error(`Frontmatter line ${i + 2}: only one level of nesting is supported.`);
      parent = {};
      data[key] = parent;
      continue;
    }
    const value = unquote(rawValue, i + 2);
    if (indent) parent![key] = value;
    else {
      parent = null;
      data[key] = value;
    }
  }
  return { data, body: match[2] };
}

function unquote(value: string, lineNo: number): string {
  const v = value.trim();
  if (v.startsWith('"')) {
    // A double-quoted YAML string is valid JSON for the escapes we use (\" and \\).
    if (!v.endsWith('"') || v.length < 2) throw new Error(`Frontmatter line ${lineNo}: unclosed double quote.`);
    return JSON.parse(v) as string;
  }
  if (v.startsWith("'")) {
    if (!v.endsWith("'") || v.length < 2) throw new Error(`Frontmatter line ${lineNo}: unclosed single quote.`);
    return v.slice(1, -1).replaceAll("''", "'");
  }
  // In a plain YAML scalar, ": " or " #" would change the meaning: make the author quote it.
  if (v.includes(": ") || v.includes(" #")) throw new Error(`Frontmatter line ${lineNo}: quote this value, it contains ": " or " #".`);
  return v;
}

/** The tool names that src/server.ts actually registers, read from src/tools/. */
export function registeredTools(): Set<string> {
  const server = readFileSync(SERVER, "utf8");
  const names = new Set<string>();
  for (const file of readdirSync(TOOLS_DIR).filter((f) => f.endsWith(".ts"))) {
    const source = readFileSync(join(TOOLS_DIR, file), "utf8");
    // One chunk per exported register function, so a function server.ts doesn't call adds nothing.
    for (const chunk of source.split(/(?=export function )/)) {
      const fn = /^export function (register\w+)\(/.exec(chunk)?.[1];
      if (!fn || !new RegExp(`\\b${fn}\\(`).test(server)) continue;
      for (const m of chunk.matchAll(/(?:registerAppTool\(\s*server,|server\.registerTool\()\s*"([a-z_]+)"/g)) names.add(m[1]);
    }
  }
  return names;
}

function checkSkill(folder: string, tools: Set<string>): string[] {
  const problems: string[] = [];
  const path = join(SKILLS_DIR, folder, "SKILL.md");
  if (!existsSync(path)) return [`${folder}: no SKILL.md`];
  const text = readFileSync(path, "utf8");

  let parsed: ReturnType<typeof parseFrontmatter>;
  try {
    parsed = parseFrontmatter(text);
  } catch (err) {
    return [`${folder}: ${(err as Error).message}`];
  }
  const { data, body } = parsed;

  for (const key of Object.keys(data)) if (!ALLOWED_FIELDS.has(key)) problems.push(`${folder}: unknown frontmatter field "${key}"`);

  const name = data.name;
  if (typeof name !== "string") problems.push(`${folder}: name is missing`);
  else {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 64)
      problems.push(`${folder}: name "${name}" must be 1 to 64 lowercase letters, digits and single hyphens`);
    if (name !== folder) problems.push(`${folder}: name "${name}" must equal the folder name`);
  }

  const description = data.description;
  if (typeof description !== "string" || description.trim() === "") problems.push(`${folder}: description is missing`);
  else if (description.length > 1024) problems.push(`${folder}: description is ${description.length} characters, over 1,024`);

  if (data.metadata !== undefined && typeof data.metadata !== "object") problems.push(`${folder}: metadata must be a map`);

  const lines = text.split(/\r?\n/).length;
  if (lines > 500) problems.push(`${folder}: SKILL.md is ${lines} lines; the spec recommends under 500`);

  const mentioned = new Set([...body.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]).filter((w) => TOOL_LIKE.test(w)));
  for (const tool of mentioned) if (!tools.has(tool)) problems.push(`${folder}: mentions \`${tool}\`, which src/server.ts doesn't register`);
  return problems;
}

const tools = registeredTools();
const folders = readdirSync(SKILLS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
const problems = folders.flatMap((f) => checkSkill(f, tools));

if (folders.length === 0) problems.push(`no skill folders in ${SKILLS_DIR}`);
if (problems.length > 0) {
  console.error(`Skill check failed:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log(`Skill check passed: ${folders.join(", ")} (${tools.size} registered tools).`);
