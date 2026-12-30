// Level 4 of the verification: do the server's answers match mine?
//
//   npm run verify:login -- --as A    sign in as the test user of Company A
//   npm run verify:login -- --as B    the same for Company B (use a private window)
//   npm run verify:oracle             compare every case in verification/oracle.md
//
// It calls the deployed server's tools over MCP as both test users, with
// read-only tokens, and compares each structured result with the answer in
// verification/oracle.md. It knows the questions, never the answers: those come
// only from that file. Case 16 needs a chat, so it belongs to the browser check.
//
// It reports and stops: it changes nothing on the server, and it can't say
// whether the oracle or the code is wrong. The table goes to
// verification/comparison.md. Exit code 1 means at least one mismatch.
//
//   npm run verify:oracle -- --oracle other.md    read another oracle, print only
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { call, fromFile, SERVER_URL, VERIFY_TOKEN_FILE } from "./evals-server.ts";

type Who = "A" | "B";
type Args = Record<string, unknown>;
type Data = Record<string, any>; // Tool results differ per tool; each case below reads only its own fields.
type Case = {
  as: Who[];
  tool: string;
  args: Args;
  /** The shape the oracle's answer must have, so a typing slip isn't reported as a mismatch. */
  format: RegExp;
  example: string;
  /** The tool's answer, written the way the oracle writes it. */
  read: (data: Data) => string;
};

const MONEY = String.raw`\d+\.\d{2}`;
const ONE_AMOUNT = { format: new RegExp(`^${MONEY}$`), example: "12345.00" };
const AMOUNT_AND_ORDERS = { format: new RegExp(`^${MONEY}; \\d+ orders$`), example: "12345.00; 12 orders" };
const RANKING = { format: new RegExp(`^[^;]+ ${MONEY}(; [^;]+ ${MONEY})*$`), example: "First Name 500.00; Second Name 400.00" };
const ORDERS = { format: new RegExp(`^(none|\\d+ ${MONEY}(; \\d+ ${MONEY})*)$`), example: "1050 500.00; 1051 400.00" };

const money = (n: number) => n.toFixed(2);
const ranked = (rows: Data[], name: string) => rows.map((r) => `${r[name]} ${money(r.revenue)}`).join("; ");
const totals = (d: Data) => `${money(d.totals.revenue)}; ${d.totals.orders} orders`;
// One page holds every order a case asks for. If not, comparing would hide the rest.
const wholePage = (d: Data): Data[] => {
  if (d.next_cursor !== null) throw new Error("more than one page of orders, so the comparison would be incomplete");
  return d.orders;
};
const orderList = (d: Data) => wholePage(d).map((o) => `${o.order_id} ${money(o.total)}`).join("; ") || "none";

const YEAR = { from: "2026-01-01", to: "2026-12-31" };
const JINNAH: Args = { customer: "Jinnah Stationers", from: "2026-12-28", to: "2026-12-28", limit: 50 };

const CASES: Record<number, Case> = {
  1: { as: ["A"], tool: "get_sales_summary", args: { group_by: "month", from: "2026-04-01", to: "2026-06-30" }, ...ONE_AMOUNT, read: (d) => money(d.totals.revenue) },
  2: {
    as: ["A"],
    tool: "get_sales_summary",
    args: { group_by: "product", from: "2026-01-01", to: "2026-09-30", top: 36 },
    ...ONE_AMOUNT,
    read: (d) => {
      const desk = d.rows.find((r: Data) => r.group === "Oak Office Desk");
      return desk ? money(desk.revenue) : "not in the result";
    },
  },
  3: { as: ["A"], tool: "answer_business_question", args: { question: "average_order_value", year: 2026 }, ...ONE_AMOUNT, read: (d) => money(d.rows[0].average_order_value) },
  4: { as: ["A"], tool: "get_sales_summary", args: { group_by: "product", from: "2026-01-01", to: "2026-06-30", top: 5 }, ...RANKING, read: (d) => ranked(d.rows, "group") },
  5: { as: ["A"], tool: "get_sales_summary", args: { group_by: "customer", from: "2026-07-01", to: "2026-09-30", top: 3 }, ...RANKING, read: (d) => ranked(d.rows, "group") },
  6: { as: ["A"], tool: "answer_business_question", args: { question: "revenue_by_category", year: 2026 }, ...RANKING, read: (d) => ranked(d.rows, "category") },
  7: { as: ["A"], tool: "get_sales_summary", args: { group_by: "month", from: "2026-09-01", to: "2026-09-30" }, ...AMOUNT_AND_ORDERS, read: totals },
  8: { as: ["A"], tool: "list_orders", args: { from: "2026-10-31", to: "2026-10-31", limit: 50 }, ...ORDERS, read: orderList },
  9: { as: ["A"], tool: "list_orders", args: { from: "2026-01-01", to: "2026-01-01", limit: 50 }, ...ORDERS, read: orderList },
  10: { as: ["A"], tool: "get_sales_summary", args: { group_by: "month", from: "2025-12-01", to: "2025-12-31" }, ...AMOUNT_AND_ORDERS, read: totals },
  11: {
    as: ["A"],
    tool: "list_orders",
    args: { customer: "Hamid & Sons", ...YEAR, limit: 50 },
    format: new RegExp(`^\\d+ orders; \\d{4}-\\d{2}-\\d{2}; ${MONEY}$`),
    example: "12 orders; 2026-05-20; 500.00",
    read: (d) => {
      const orders = wholePage(d);
      return orders.length === 0 ? "none" : `${d.matching_orders} orders; ${orders[0].order_date}; ${money(orders[0].total)}`;
    },
  },
  12: {
    as: ["A"],
    tool: "answer_business_question",
    args: { question: "revenue_by_city", year: 2026 },
    ...ONE_AMOUNT,
    read: (d) => {
      const city = d.rows.find((r: Data) => r.city === "Islamabad");
      return city ? money(city.revenue) : "not in the result";
    },
  },
  13: { as: ["A", "B"], tool: "get_sales_summary", args: { group_by: "month", from: "2026-12-01", to: "2026-12-31" }, ...AMOUNT_AND_ORDERS, read: totals },
  14: { as: ["A"], tool: "list_orders", args: JINNAH, ...ORDERS, read: orderList },
  15: {
    as: ["A", "B"],
    tool: "search_sales_policy",
    args: { question: "What is the biggest discount I can give a brand new customer?" },
    format: /^\d+%$/,
    example: "A: 5% <br>B: 7%",
    // Every new-customer limit it was shown, so another company's rule would appear here too.
    read: (d) => {
      const rules = (d.passages as Data[]).filter((p) => /new customer/i.test(p.content));
      return rules.map((p) => p.content.match(/\d+%/)?.[0] ?? "no percentage").join(" and ") || "no rule found";
    },
  },
};
const BROWSER_ONLY = [16];

// The match rule: figures exactly, names by spelling but not capitals.
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Reads the kept cases: number -> { A: answer, B: answer }. */
function readOracle(file: string): { answers: Map<number, Partial<Record<Who, string>>>; skipped: number[] } {
  const answers = new Map<number, Partial<Record<Who, string>>>();
  const skipped: number[] = [];
  const problems: string[] = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!/^\| \d+ \|/.test(line)) continue;
    const cells = line.split("|").map((c) => c.trim());
    const id = Number(cells[1]);
    if (cells.length !== 11) problems.push(`case ${id}: the row has a | too many or too few`);
    if (cells[7] !== "yes" || BROWSER_ONLY.includes(id)) {
      skipped.push(id);
      continue;
    }
    const spec = CASES[id];
    if (!spec) {
      problems.push(`case ${id}: the script doesn't know this case`);
      continue;
    }
    const found: Partial<Record<Who, string>> = {};
    for (const who of spec.as) {
      const text = spec.as.length === 1 ? cells[8]! : (cells[8]!.split(/\s*<br>\s*/).find((part) => part.startsWith(`${who}:`))?.slice(2).trim() ?? "");
      if (!spec.format.test(text)) problems.push(`case ${id}${spec.as.length > 1 ? `, Company ${who}` : ""}: "${text}" isn't in the expected form, such as ${spec.example}`);
      found[who] = text;
    }
    answers.set(id, found);
  }
  if (problems.length > 0) throw new Error(`Fix these in ${file} first:\n- ${problems.join("\n- ")}`);
  if (answers.size === 0) throw new Error(`No kept cases in ${file}.`);
  return { answers, skipped };
}

async function callTool(token: string, tool: string, args: Args): Promise<Data> {
  const result = await call("tools/call", { name: tool, arguments: args }, token);
  if (result.isError) throw new Error(`the tool answered with an error: ${JSON.stringify(result.content).slice(0, 300)}`);
  if (!result.structuredContent) throw new Error("the tool sent no structured result");
  return result.structuredContent as Data;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { oracle: { type: "string", default: "verification/oracle.md" } } });
  const { answers, skipped } = readOracle(values.oracle);
  const token = (who: Who) => fromFile(VERIFY_TOKEN_FILE, `VERIFY_TOKEN_${who}`, `Run npm run verify:login -- --as ${who} first.`);
  const tokens: Record<Who, string> = { A: token("A"), B: token("B") };

  // Case 14 expects nothing as Company A. That proves something only if the
  // order is really there for Company B, which also shows the sign-ins aren't swapped.
  const control = await callTool(tokens.B, "list_orders", JINNAH);
  if (control.matching_orders !== 1) throw new Error("Signed in as B, the 28 December order isn't there. Are the two sign-ins swapped, or both for the same company?");

  const rows: { id: number; who: Who; call: string; oracle: string; server: string; ok: boolean }[] = [];
  for (const [id, wanted] of answers) {
    const spec = CASES[id]!;
    for (const who of spec.as) {
      let server: string;
      try {
        server = spec.read(await callTool(tokens[who], spec.tool, spec.args));
      } catch (err) {
        server = `ERROR: ${err instanceof Error ? err.message : String(err)}`;
      }
      rows.push({ id, who, call: `${spec.tool} ${JSON.stringify(spec.args)}`, oracle: wanted[who]!, server, ok: same(wanted[who]!, server) });
    }
  }

  const wrong = rows.filter((r) => !r.ok);
  for (const r of rows) console.log(`${r.ok ? "match   " : "MISMATCH"}  case ${r.id} (${r.who})  oracle: ${r.oracle}  |  server: ${r.server}`);
  const summary = `${rows.length - wrong.length} of ${rows.length} comparisons match, over ${answers.size} cases.`;
  console.log(`\n${summary} Not compared here: ${skipped.map((n) => `case ${n}`).join(", ") || "none"}.`);

  if (values.oracle === "verification/oracle.md") {
    const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
    const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");
    writeFileSync(
      "verification/comparison.md",
      [
        "# Oracle against server",
        "",
        `Made by \`npm run verify:oracle\` on ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC, against ${SERVER_URL}, with the repository at ${commit}. Don't edit it by hand.`,
        "",
        `**${summary}** Control: the order of 28 December is there for Company B.`,
        `Not compared here: ${skipped.map((n) => `case ${n}`).join(", ") || "none"} (${BROWSER_ONLY.join(", ")} belongs to the browser check).`,
        "",
        "| Case | As | Tool call | Oracle | Server | Result |",
        "| --- | --- | --- | --- | --- | --- |",
        ...rows.map((r) => `| ${r.id} | ${r.who} | \`${cell(r.call)}\` | ${cell(r.oracle)} | ${cell(r.server)} | ${r.ok ? "match" : "**mismatch**"} |`),
        "",
      ].join("\n"),
    );
    console.log("Written to verification/comparison.md.");
  }
  if (wrong.length > 0) process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
