// The evals: does the model pick the right tool from our descriptions?
//
//   npm run evals                 both parts, against the staging server
//   npm run evals -- --choice     part 1 only
//   npm run evals -- --connector  part 2 only
//   npm run evals -- --reps 3     ask each prompt 3 times in part 1 (a model can answer differently)
//   npm run evals -- --only m08,s04
//   npm run evals -- --definitions file.json   part 1 with definitions from a file, not from staging
//
// Part 1, choice only: sends each prompt in evals/prompts.json to the Claude
// API with the server's tool definitions, and checks the first tool the model
// asks for and its arguments. Nothing runs: we never answer the tool call.
//
// Part 2, for real: the read-only prompts, with the staging server attached
// through the API's MCP connector, which calls the tools itself. Write tools
// are switched off there, and the token can only read (npm run evals:login).
//
// Results: evals/results/choice.md and connector.md, with the raw answers in
// .json beside them (git-ignored: part 2's hold the company's sales data).
// Neither part sees a widget. "Widget" in the table is the one the chosen tool
// is linked to; whether it appears and works is the manual pass (evals/manual-pass.md).
//
// Needs ANTHROPIC_API_KEY in .dev.vars. Each run costs a little: see the total it prints.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { Definitions, fromFile, isReadOnly, readDefinitions, SERVER_URL, TOKEN_FILE, type ToolDefinition, widgetOf } from "./evals-server.ts";

const MODEL = process.env.EVAL_MODEL ?? "claude-opus-5-6";
const AT_ONCE = 5;
const OUT = "evals/results";

const Prompt = z.strictObject({
  id: z.string(),
  who: z.enum(["manager", "staff"]),
  prompt: z.string(),
  tool: z.union([z.string(), z.array(z.string()).min(1), z.null()]),
  args: z.record(z.string(), z.unknown()),
  widget: z.string().nullable(),
  // Tools that must ALL be asked for in the first answer, when one alone can't give it.
  together: z.array(z.string()).optional(),
  connector: z.boolean().default(false),
  note: z.string().optional(),
});
type Prompt = z.infer<typeof Prompt>;
const PromptFile = z.object({ about: z.string(), today: z.iso.date(), prompts: z.array(Prompt) });

type Call = { name: string; input: Record<string, unknown> };
type Verdict = "pass" | "wrong tool" | "wrong arguments" | "error";
type Row = { prompt: Prompt; rep: number; verdict: Verdict; why: string; calls: Call[]; text: string; stop: string | null; model: string };

// ---------------------------------------------------------------------------
// Grading: plain code, no second model.
// ---------------------------------------------------------------------------

function matches(expected: unknown, actual: unknown): boolean {
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((e, i) => matches(e, actual[i]));
  if (expected !== null && typeof expected === "object") {
    const rule = expected as Record<string, unknown>;
    if ("absent" in rule) return actual === undefined || actual === null;
    if ("has" in rule) return typeof actual === "string" && actual.toLowerCase().includes(String(rule.has).toLowerCase());
    if ("in" in rule) return (rule.in as unknown[]).some((v) => v === (actual ?? null));
    return actual !== null && typeof actual === "object" && Object.entries(rule).every(([k, v]) => matches(v, (actual as Record<string, unknown>)[k]));
  }
  return expected === actual;
}

const accepted = (p: Prompt): (string | null)[] => (Array.isArray(p.tool) ? p.tool : [p.tool]);

function grade(p: Prompt, calls: Call[], tools: Map<string, ToolDefinition>): { verdict: Verdict; why: string } {
  const [first, ...rest] = calls;
  if (!accepted(p).includes(first?.name ?? null)) return { verdict: "wrong tool", why: `expected ${accepted(p).join(" or ") || "no tool"}, got ${first?.name ?? "no tool"}` };
  const missing = (p.together ?? []).filter((name) => !calls.some((c) => c.name === name));
  if (missing.length) return { verdict: "wrong tool", why: `also needed ${missing.join(" and ")}` };
  // A right first call doesn't excuse changing something nobody asked for.
  const extra = rest.find((c) => tools.get(c.name)?.annotations?.readOnlyHint !== true && !accepted(p).includes(c.name));
  if (extra) return { verdict: "wrong tool", why: `also called ${extra.name}, which changes something` };
  // The arguments belong to the first tool listed; a careful look first has none to check.
  if (first && first.name === accepted(p)[0]) {
    const bad = Object.keys(p.args).filter((k) => !matches(p.args[k], first.input[k]));
    if (bad.length) return { verdict: "wrong arguments", why: bad.map((k) => `${k}: wanted ${JSON.stringify(p.args[k])}, got ${JSON.stringify(first.input[k]) ?? "nothing"}`).join("; ") };
  }
  return { verdict: "pass", why: "" };
}

// ---------------------------------------------------------------------------
// Asking the model
// ---------------------------------------------------------------------------

const spent = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
function count(u: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number | null; cache_creation_input_tokens: number | null }): void {
  spent.input += u.input_tokens;
  spent.output += u.output_tokens;
  spent.cacheRead += u.cache_read_input_tokens ?? 0;
  spent.cacheWrite += u.cache_creation_input_tokens ?? 0;
}

// A few at a time; the first alone, so that it fills the prompt cache for the rest.
async function inBatches<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += i === 0 ? 1 : AT_ONCE) results.push(...(await Promise.all(items.slice(i, i === 0 ? 1 : i + AT_ONCE).map(run))));
  return results;
}

const systemText = (d: Definitions, today: string) => `Today is ${today}.\n\nThe Stockroom connector is connected. Its instructions:\n${d.instructions}`;

function rowFrom(p: Prompt, rep: number, calls: Call[], answer: { stop_reason: string | null; model: string }, text: string, tools: Map<string, ToolDefinition>): Row {
  const base = { prompt: p, rep, calls, text, stop: answer.stop_reason, model: answer.model };
  // A cut-off or refused answer says nothing about our descriptions, so it is not a fail.
  if (answer.stop_reason !== "tool_use" && answer.stop_reason !== "end_turn") return { ...base, verdict: "error", why: `the answer stopped early: ${answer.stop_reason}` };
  return { ...base, ...grade(p, calls, tools) };
}

const errorRow = (p: Prompt, rep: number, err: unknown): Row => ({ prompt: p, rep, verdict: "error", why: err instanceof Anthropic.APIError ? `API error ${err.status}: ${err.message.slice(0, 200)}` : String(err), calls: [], text: "", stop: null, model: "" });

async function askChoice(client: Anthropic, d: Definitions, today: string, tools: Map<string, ToolDefinition>, p: Prompt, rep: number): Promise<Row> {
  try {
    const answer = await client.messages.create({
      model: MODEL,
      max_tokens: 8000,
      system: [{ type: "text", text: systemText(d, today), cache_control: { type: "ephemeral" } }],
      tools: d.tools.map((t): Anthropic.Tool => ({ name: t.name, description: t.description, input_schema: t.inputSchema })),
      messages: [{ role: "user", content: p.prompt }],
    });
    count(answer.usage);
    const calls = answer.content.flatMap((b) => (b.type === "tool_use" ? [{ name: b.name, input: b.input as Record<string, unknown> }] : []));
    return rowFrom(p, rep, calls, answer, answer.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n"), tools);
  } catch (err) {
    return errorRow(p, rep, err);
  }
}

async function askForReal(client: Anthropic, d: Definitions, today: string, tools: Map<string, ToolDefinition>, token: string, p: Prompt): Promise<Row & { failedCalls: string[] }> {
  try {
    const answer = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ["mcp-client-2026-11-21"],
      system: systemText(d, today),
      mcp_servers: [{ type: "url", url: SERVER_URL, name: "stockroom", authorization_token: token }],
      // Everything off, then only the read-only tools on: a new write tool stays off by itself.
      tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom", default_config: { enabled: false }, configs: Object.fromEntries(d.tools.filter(isReadOnly).map((t) => [t.name, { enabled: true }])) }],
      messages: [{ role: "user", content: p.prompt }],
    });
    count(answer.usage);
    const calls: Call[] = [];
    const nameOf = new Map<string, string>();
    const failedCalls: string[] = [];
    for (const b of answer.content) {
      if (b.type === "mcp_tool_use") {
        calls.push({ name: b.name, input: b.input as Record<string, unknown> });
        nameOf.set(b.id, b.name);
      } else if (b.type === "mcp_tool_result" && b.is_error) failedCalls.push(nameOf.get(b.tool_use_id) ?? "a tool");
    }
    const row = rowFrom(p, 1, calls, answer, answer.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n"), tools);
    if (failedCalls.length && row.verdict === "pass") return { ...row, verdict: "error", why: `the right tool, but it returned an error: ${failedCalls.join(", ")}`, failedCalls };
    return { ...row, failedCalls };
  } catch (err) {
    return { ...errorRow(p, 1, err), failedCalls: [] };
  }
}

// ---------------------------------------------------------------------------
// The results tables
// ---------------------------------------------------------------------------

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
const showCall = (c: Call) => `${c.name}(${Object.entries(c.input).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(", ")})`;

const byPrompt = (rows: Row[]): Row[][] => [...Map.groupBy(rows, (r) => r.prompt.id).values()];

function report(title: string, file: string, rows: Row[], tools: Map<string, ToolDefinition>, source: string, extra: string[]): void {
  const passed = rows.filter((r) => r.verdict === "pass").length;
  const errors = rows.filter((r) => r.verdict === "error").length;
  const prompts = byPrompt(rows);
  const always = prompts.filter((asked) => asked.every((r) => r.verdict === "pass")).length;
  const lines = [
    `# ${title}`,
    "",
    `**${always} of ${prompts.length} prompts passed${rows.length > prompts.length ? ` every time they were asked, and ${passed} of ${rows.length} answers` : ""}**${errors ? `, and ${errors} answers were not usable (not counted as passes)` : ""}. Model: ${MODEL}. Run: ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC.`,
    "",
    `Tool definitions from: ${source}`,
    "",
    ...extra,
    "| # | Who | Prompt | Expected tool | What the model called | Widget | Result |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...byPrompt(rows).map((asked) => {
      // One line per prompt, however many times it was asked: each different answer once.
      const p = asked[0]!.prompt;
      const once = (all: string[]) => [...new Set(all)].join("<br>");
      const ok = asked.filter((r) => r.verdict === "pass").length;
      const widgets = once(asked.map((r) => widgetOf(tools.get(r.calls[0]?.name ?? "")) ?? "none"));
      const why = once(asked.filter((r) => r.why).map((r) => `${r.verdict}: ${cell(r.why)}`));
      const result = asked.length === 1 ? (ok ? "pass" : "") : `${ok} of ${asked.length} passed`;
      return `| ${p.id} | ${p.who} | ${cell(p.prompt)} | ${accepted(p).map((t) => t ?? "none").join(" or ")} | ${once(asked.map((r) => cell(r.calls.map(showCall).join(", then ")) || "no tool"))} | ${widgets} | ${[result, why].filter(Boolean).join(". ")} |`;
    }),
    "",
  ];
  mkdirSync(OUT, { recursive: true });
  writeFileSync(`${OUT}/${file}.md`, lines.join("\n"));
  writeFileSync(`${OUT}/${file}.json`, JSON.stringify(rows.map((r) => ({ ...r, prompt: r.prompt.id })), null, 2));
  console.log(`\n${title}: ${always} of ${prompts.length} prompts passed every time (${passed} of ${rows.length} answers). See ${OUT}/${file}.md`);
  for (const r of rows.filter((r) => r.verdict !== "pass")) console.log(`- ${r.prompt.id} "${r.prompt.prompt}"\n    ${r.verdict}: ${r.why}`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { choice: { type: "boolean" }, connector: { type: "boolean" }, reps: { type: "string", default: "1" }, only: { type: "string" }, definitions: { type: "string" } },
  });
  const both = !values.choice && !values.connector;
  const reps = z.coerce.number().int().min(1).max(10).parse(values.reps);
  const file = PromptFile.parse(JSON.parse(readFileSync("evals/prompts.json", "utf8")));
  const only = values.only?.split(",");
  const prompts = file.prompts.filter((p) => !only || only.includes(p.id));
  if (values.definitions && !values.choice) throw new Error("--definitions goes with --choice: part 2 always uses the real server.");

  const client = new Anthropic({ apiKey: fromFile(".dev.vars", "ANTHROPIC_API_KEY", "Add it there; the evals call the Claude API.") });
  const token = values.definitions ? "" : fromFile(TOKEN_FILE, "EVAL_MCP_TOKEN", "Run npm run evals:login first.");
  const definitions = values.definitions ? Definitions.parse(JSON.parse(readFileSync(values.definitions, "utf8"))) : await readDefinitions(token);
  const tools = new Map(definitions.tools.map((t) => [t.name, t]));

  // A misspelt or removed tool, or a widget that isn't the tool's, is a mistake in the prompts file, not a failed eval.
  for (const p of file.prompts) {
    for (const name of accepted(p)) if (name !== null && !tools.has(name)) throw new Error(`${p.id} expects ${name}, which the server doesn't have.`);
    const expected = accepted(p)[0];
    if (expected && widgetOf(tools.get(expected)) !== p.widget) throw new Error(`${p.id} expects widget ${p.widget}, but ${expected} is linked to ${widgetOf(tools.get(expected))}.`);
    if (p.connector && !accepted(p).every((name) => name !== null && isReadOnly(tools.get(name)!))) throw new Error(`${p.id} is marked for part 2 but expects a tool that isn't read-only.`);
  }

  if (both || values.choice) {
    const asked = prompts.flatMap((p) => Array.from({ length: reps }, (_, i) => ({ p, rep: i + 1 })));
    const rows = await inBatches(asked, ({ p, rep }) => askChoice(client, definitions, file.today, tools, p, rep));
    const covered = new Set(file.prompts.flatMap(accepted));
    const untested = definitions.tools.map((t) => t.name).filter((name) => !covered.has(name));
    report("Choice-only eval", "choice", rows, tools, definitions.source, [`Tools no prompt expects: ${untested.join(", ") || "none"}.`, ""]);
  }
  if (both || values.connector) {
    const chosen = prompts.filter((p) => p.connector);
    const rows = await inBatches(chosen, (p) => askForReal(client, definitions, file.today, tools, token, p));
    report("Read-only run through the MCP connector", "connector", rows, tools, definitions.source, ["The tools really ran. Only read-only tools were switched on, and the token could only read.", ""]);
  }
  console.log(`\nTokens: ${spent.input} new, ${spent.cacheWrite} written to the cache, ${spent.cacheRead} read from it, ${spent.output} out.`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
