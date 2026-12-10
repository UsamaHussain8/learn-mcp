// Measures search by meaning with the fixed question set in evals/retrieval.json
// (book lesson 19.16), and compares search by words with it for products.
//
//   npm run eval:retrieval        the real model, bge-m3 on Workers AI (needs .dev.vars.workers-ai)
//   npm run eval:retrieval:ci     the test embedder, and fail if a number dropped (what CI runs)
//
// Flags, after "--" (npm run eval:retrieval -- --check):
//   --test-embedder   embed with the deterministic test embedder: no network, no token
//   --check           exit with an error if either number is below evals/retrieval-baseline.json
//   --save-baseline   write this run's numbers there as the new baseline for this model
//
// It needs no Neon branch and no login. It runs the real migrations in PGlite,
// Postgres compiled to WebAssembly with pgvector, inside this process; copies
// the sample company twice; loads policies/a into one and policies/b into the
// other with the real loading code; and searches with the real search code,
// as the connector role under row-level security, the way the Worker does.
// Only the database is different. Search is exact (there is no vector index),
// so the order is the same as on Neon.
//
// What it reports:
// - found in the top three: answerable questions whose expected rule came back
//   among the three nearest passages AND above the threshold (a rule below the
//   threshold is never shown to the model, so it doesn't count);
// - correct abstentions: off-topic questions where nothing reached the threshold;
// - a sweep: both numbers at every threshold from 0.10 to 0.90, so the
//   threshold can be chosen from evidence, and a suggested value.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createPgConfig } from "@electric-sql/pglite/node-postgres";
import { vector } from "@electric-sql/pglite-pgvector";
import pg from "pg";
import { z } from "zod";
import type { Db } from "../src/db/client.ts";
import { applyMigrations } from "../src/db/migrations.ts";
import { copyDemoCompany } from "../src/db/seed.ts";
import { inTenant } from "../src/db/tenant.ts";
import { type Embedder, testEmbedder } from "../src/retrieval/embed.ts";
import {
  type Nearest,
  nearestPolicies,
  POLICY_THRESHOLDS,
  type PolicyHit,
  PRODUCT_THRESHOLDS,
  type SearchOutcome,
  searchProducts,
  searchProductsByWords,
  searchProductsHybrid,
  TOP_K,
} from "../src/retrieval/search.ts";
import { splitPolicy } from "../src/retrieval/split.ts";
import { embedProductDescriptions, replacePolicyDocument } from "../src/retrieval/store.ts";
import { readMigrations } from "./migrate.ts";
import { workersAiFromFile } from "./workers-ai.ts";

const QUESTION_SET = "evals/retrieval.json";
const BASELINE = "evals/retrieval-baseline.json";

// The question set's shape, checked before anything runs.
const Expected = z.union([z.literal("abstain"), z.object({ document: z.string(), line: z.number().int().positive() })]);
const QuestionSet = z.object({
  questions: z.array(z.object({ id: z.string(), company: z.enum(["a", "b"]), question: z.string().min(3), expected: Expected })),
  products: z.array(z.object({ id: z.string(), kind: z.enum(["code", "meaning"]), query: z.string().min(2), expected: z.string() })),
});
type Question = z.infer<typeof QuestionSet>["questions"][number];

const Scores = z.object({ found_in_top_three: z.number().int(), answerable: z.number().int(), correct_abstentions: z.number().int(), off_topic: z.number().int() });
type Scores = z.infer<typeof Scores>;
const Baseline = z.record(z.string(), Scores);

// One made-up company per policy set. The IDs only need the shape copyDemoCompany checks.
const COMPANY = { a: "eval_company_a", b: "eval_company_b" } as const;

// Every search runs as the Worker's does: in one transaction with the company
// set, as stockroom_connector (no BYPASSRLS), then rolled back.
function asConnector<T>(db: Db, orgId: string, work: (db: Db) => Promise<T>): Promise<T> {
  return inTenant(
    db,
    { orgId },
    async (tx) => {
      await tx.query("SET LOCAL ROLE stockroom_connector");
      return work(tx);
    },
    "rollback",
  );
}

function rowsOf<T>(n: Nearest<T>, what: string): T[] {
  if (n.status === "ok") return n.rows;
  throw new Error(n.status === "empty" ? `Nothing searchable was loaded for ${what}.` : `${what} was embedded with ${n.stored.join(", ")}.`);
}

function hitsOf<T>(o: SearchOutcome<T>): T[] {
  if (o.status === "ok") return o.hits;
  throw new Error(o.status === "empty" ? "No product embeddings were loaded." : `Products were embedded with ${o.stored.join(", ")}.`);
}

type PolicyRun = { q: Question; rows: PolicyHit[] };

function scoreAt(runs: PolicyRun[], threshold: number): Scores {
  let found = 0;
  let abstained = 0;
  let answerable = 0;
  for (const { q, rows } of runs) {
    if (q.expected === "abstain") {
      if ((rows[0]?.similarity ?? -1) < threshold) abstained++;
    } else {
      answerable++;
      const e = q.expected;
      if (rows.some((r) => r.file === e.document && r.line === e.line && r.similarity >= threshold)) found++;
    }
  }
  return { found_in_top_three: found, answerable, correct_abstentions: abstained, off_topic: runs.length - answerable };
}

// The widest run of thresholds with the best total, and its middle: the value
// furthest from both kinds of mistake.
function suggest(sweep: { t: number; s: Scores }[]): { best: number; from: number; to: number; pick: number } {
  const total = (s: Scores) => s.found_in_top_three + s.correct_abstentions;
  const best = Math.max(...sweep.map((x) => total(x.s)));
  let widest: { t: number }[] = [];
  let current: { t: number }[] = [];
  for (const x of sweep) {
    if (total(x.s) === best) current.push(x);
    else current = [];
    if (current.length > widest.length) widest = [...current];
  }
  const from = widest[0]!.t;
  const to = widest[widest.length - 1]!.t;
  return { best, from, to, pick: Math.round(((from + to) / 2) * 100) / 100 };
}

const f2 = (n: number | undefined) => (n === undefined ? "  -  " : n.toFixed(2).padStart(5));

async function main(): Promise<void> {
  const flags = new Set(process.argv.slice(2));
  for (const flag of flags) {
    if (!["--test-embedder", "--check", "--save-baseline"].includes(flag)) throw new Error(`Unknown flag ${flag}. Use --test-embedder, --check or --save-baseline.`);
  }
  const set = QuestionSet.parse(JSON.parse(readFileSync(QUESTION_SET, "utf8")));
  const embedder: Embedder = flags.has("--test-embedder") ? testEmbedder : workersAiFromFile();
  const policyThreshold = POLICY_THRESHOLDS[embedder.model];
  const productThreshold = PRODUCT_THRESHOLDS[embedder.model];
  if (policyThreshold === undefined || productThreshold === undefined) throw new Error(`src/retrieval/search.ts has no threshold for ${embedder.model}.`);

  console.log(`Retrieval eval: ${set.questions.length} policy questions, ${set.products.length} product searches, model ${embedder.model}`);
  console.log("Starting Postgres (PGlite) and applying db/migrations ...");
  const lite = await PGlite.create({ extensions: { vector } });
  // PGlite's adapter stands in for a network connection, so pg's own Client
  // (the same driver the Worker uses) talks to it. Its config type is PGlite's
  // own class, which pg's ClientConfig doesn't name.
  const client = new pg.Client(createPgConfig(lite) as unknown as pg.ClientConfig);
  await client.connect();
  try {
    const db: Db = client;
    await applyMigrations(db, readMigrations());

    // Two companies with the sample data, each with its own policy set.
    for (const [policySet, orgId] of Object.entries(COMPANY)) {
      await copyDemoCompany(db, orgId);
      const dir = join("policies", policySet);
      const files = ["discounts.md", "returns.md", "credit-terms.md"];
      await inTenant(db, { orgId }, async (tx) => {
        for (const file of files) await replacePolicyDocument(tx, orgId, splitPolicy(file, readFileSync(join(dir, file), "utf8")), embedder, "eval");
        await embedProductDescriptions(tx, orgId, embedder);
      });
    }

    // ---- Policy questions ------------------------------------------------
    const vectors = await embedder.embed(set.questions.map((q) => q.question));
    const runs: PolicyRun[] = [];
    for (const [i, q] of set.questions.entries()) {
      const orgId = COMPANY[q.company];
      const nearest = await asConnector(db, orgId, (tx) => nearestPolicies(tx, orgId, embedder.model, vectors[i]!, TOP_K));
      runs.push({ q, rows: rowsOf(nearest, `company ${q.company}'s policies`) });
    }

    console.log(`\nPolicy questions, threshold ${policyThreshold} (src/retrieval/search.ts):`);
    for (const { q, rows } of runs) {
      const best = rows[0]?.similarity;
      let verdict: string;
      if (q.expected === "abstain") {
        verdict = (best ?? -1) < policyThreshold ? "ok   abstained" : `MISS answered from ${rows[0]!.file}:${rows[0]!.line}`;
      } else {
        const e = q.expected;
        const place = rows.findIndex((r) => r.file === e.document && r.line === e.line);
        const hit = place >= 0 ? rows[place]! : undefined;
        verdict =
          hit && hit.similarity >= policyThreshold
            ? `ok   ${e.document}:${e.line} at place ${place + 1}`
            : hit
              ? `MISS ${e.document}:${e.line} at place ${place + 1}, but below the threshold (${f2(hit.similarity).trim()})`
              : `MISS ${e.document}:${e.line} not in the top ${TOP_K}`;
      }
      const top = rows.map((r) => `${r.file}:${r.line} ${f2(r.similarity).trim()}`).join(", ");
      console.log(`  ${q.id.padEnd(3)} best ${f2(best)}  ${verdict}\n        ${q.question}\n        top ${TOP_K}: ${top}`);
    }

    const scores = scoreAt(runs, policyThreshold);
    console.log(
      `\nFound in the top three: ${scores.found_in_top_three} of ${scores.answerable}` +
        `\nCorrect abstentions:    ${scores.correct_abstentions} of ${scores.off_topic}`,
    );

    // The sweep: the same results, cut at every threshold.
    const sweep = [];
    for (let t = 0.1; t <= 0.9 + 1e-9; t += 0.05) {
      const rounded = Math.round(t * 100) / 100;
      sweep.push({ t: rounded, s: scoreAt(runs, rounded) });
    }
    console.log("\nThreshold sweep (found in top three / correct abstentions):");
    for (const { t, s } of sweep) {
      const mark = Math.abs(t - policyThreshold) < 1e-9 ? "  <- current" : "";
      console.log(`  ${t.toFixed(2)}   ${String(s.found_in_top_three).padStart(2)}/${s.answerable}   ${s.correct_abstentions}/${s.off_topic}${mark}`);
    }
    // The suggestion uses a finer sweep, in steps of 0.01.
    const fine = Array.from({ length: 101 }, (_, i) => ({ t: i / 100, s: scoreAt(runs, i / 100) }));
    const s = suggest(fine);
    console.log(
      `Suggested threshold for ${embedder.model}: ${s.pick.toFixed(2)} (every threshold from ${s.from.toFixed(2)} to ${s.to.toFixed(2)} gets ` +
        `${s.best} of ${set.questions.length} right; the middle leaves the most room either side). ` +
        "Change it in POLICY_THRESHOLDS in src/retrieval/search.ts, then run this again and npm test.",
    );
    if (s.to - s.from < 0.05) {
      console.log(
        "That range is narrow. With few off-topic questions a threshold can fit this set and still answer other " +
          "off-topic questions, so check it against the tests too, and consider adding off-topic questions.",
      );
    }

    // ---- Products: by meaning, by words, and both merged -------------------
    const productVectors = await embedder.embed(set.products.map((p) => p.query));
    type Method = "meaning" | "words" | "hybrid";
    const results: { id: string; kind: string; query: string; expected: string; top: Record<Method, string[]> }[] = [];
    for (const [i, p] of set.products.entries()) {
      const orgId = COMPANY.a;
      const { meaning, words, hybrid } = await asConnector(db, orgId, async (tx) => ({
        meaning: hitsOf(await searchProducts(tx, orgId, embedder.model, productVectors[i]!, 3)),
        words: await searchProductsByWords(tx, orgId, p.query, 3),
        hybrid: hitsOf(await searchProductsHybrid(tx, orgId, embedder.model, productVectors[i]!, p.query, 3)),
      }));
      results.push({
        ...p,
        top: { meaning: meaning.map((r) => r.name), words: words.map((r) => r.name), hybrid: hybrid.map((r) => r.name) },
      });
    }
    const right = (r: (typeof results)[number], m: Method) => (r.expected === "abstain" ? r.top[m].length === 0 : r.top[m].includes(r.expected));
    console.log(`\nProduct searches for company a (top three; meaning cut at ${productThreshold}):`);
    for (const r of results) {
      console.log(`  ${r.id} [${r.kind}] "${r.query}" -> expected ${r.expected}`);
      for (const m of ["meaning", "words", "hybrid"] as const) {
        console.log(`        ${m.padEnd(7)} ${right(r, m) ? "ok  " : "MISS"} ${r.top[m].join(", ") || "(nothing)"}`);
      }
    }
    const tally = (kind: string, m: Method) => {
      const rs = results.filter((r) => r.kind === kind);
      return { right: rs.filter((r) => right(r, m)).length, of: rs.length };
    };
    console.log("\n              code questions   meaning questions");
    for (const m of ["meaning", "words", "hybrid"] as const) {
      const c = tally("code", m);
      const n = tally("meaning", m);
      console.log(`  ${m.padEnd(10)}  ${c.right} of ${c.of}           ${n.right} of ${n.of}`);
    }
    // find_products uses hybrid search because a run like this showed it
    // helps. If a run ever shows it doesn't, that decision needs revisiting.
    const helps = tally("code", "hybrid").right > tally("code", "meaning").right && tally("meaning", "hybrid").right >= tally("meaning", "meaning").right;
    console.log(
      helps
        ? "Hybrid search helps: it finds more code questions than meaning alone and loses none of the others."
        : "Hybrid search doesn't help on this run. find_products uses it, so look at the misses above before keeping it.",
    );

    // ---- Baseline ----------------------------------------------------------
    let baseline: z.infer<typeof Baseline> = {};
    try {
      baseline = Baseline.parse(JSON.parse(readFileSync(BASELINE, "utf8")));
    } catch {
      // No baseline yet: --check below says so.
    }
    if (flags.has("--save-baseline")) {
      baseline[embedder.model] = scores;
      writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`);
      console.log(`\nSaved these numbers to ${BASELINE} as the baseline for ${embedder.model}.`);
    }
    if (flags.has("--check")) {
      const was = baseline[embedder.model];
      if (!was) throw new Error(`${BASELINE} has no baseline for ${embedder.model}. Run with --save-baseline once, and commit it.`);
      const drops = [];
      if (scores.found_in_top_three < was.found_in_top_three) drops.push(`found in the top three dropped from ${was.found_in_top_three} to ${scores.found_in_top_three}`);
      if (scores.correct_abstentions < was.correct_abstentions) drops.push(`correct abstentions dropped from ${was.correct_abstentions} to ${scores.correct_abstentions}`);
      if (drops.length > 0) throw new Error(`Retrieval got worse: ${drops.join("; ")}.`);
      console.log(`\nNo drop against the baseline for ${embedder.model} (${was.found_in_top_three} found, ${was.correct_abstentions} abstentions).`);
    }
  } finally {
    await client.end();
    await lite.close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
