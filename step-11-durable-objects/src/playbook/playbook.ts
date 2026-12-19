import { z } from "zod";
import type { Db } from "../db/client";

// Each company's playbook (db/migrations/0012_company_playbook.sql): its
// monthly sales target, product terms and sign-off steps. An admin sets it
// with update_company_playbook; the server renders it into the company's own
// company-playbook skill (src/skills/playbook-skill.ts) as quoted data.
//
// This file only holds the shape and the SQL, so it runs anywhere a query
// can (the Worker, the tests, a Node script). The cached read for a request
// is in store.ts.

// The limits, kept tight so a playbook stays a short page of data, not a
// place to hide a long prompt. db/migrations/0012 checks the same limits.
export const PLAYBOOK_LIMITS = {
  productTerms: 20,
  signOffSteps: 10,
  itemLength: 200,
  target: 1_000_000_000,
} as const;

// No control characters (which includes \n, \r and \t) and no Unicode line or
// paragraph separators, so every item is exactly one line. That keeps company
// text from starting a new Markdown line, such as a heading or a code fence,
// when it is rendered into the skill.
// The control characters are written out as ranges (U+0000-001F and
// U+007F-009F, exactly what \p{Cc} means) rather than as \p{Cc}. Zod copies
// this regex into the tool's JSON Schema as a "pattern", and ChatGPT checks
// tool schemas with a Python-based validator whose regex engine can't parse
// \p{...}: it rejected the whole tool list ("We couldn't confirm the
// connection"), while Claude, which checks with JavaScript, worked.
// test/tool-schemas.test.ts keeps \p{...} out of every tool schema.
const SINGLE_LINE = /^[^\u0000-\u001F\u007F-\u009F\u2028\u2029]+$/u;

const Item = (what: string) =>
  z
    .string()
    .trim()
    .min(1, `Each ${what} needs some text.`)
    .max(PLAYBOOK_LIMITS.itemLength, `Each ${what} is at most ${PLAYBOOK_LIMITS.itemLength} characters.`)
    .regex(SINGLE_LINE, `Each ${what} is one line: no line breaks, tabs or other control characters.`);

export const ProductTerms = z
  .array(Item("product term"))
  .max(PLAYBOOK_LIMITS.productTerms, `At most ${PLAYBOOK_LIMITS.productTerms} product terms.`)
  .describe(
    `Short terms for the company's products or deals, such as "Net 30 for repeat buyers". At most ${PLAYBOOK_LIMITS.productTerms}, ` +
      `each one line of 1 to ${PLAYBOOK_LIMITS.itemLength} characters. Replaces the whole list; [] clears it.`,
  );

export const SignOffSteps = z
  .array(Item("sign-off step"))
  .max(PLAYBOOK_LIMITS.signOffSteps, `At most ${PLAYBOOK_LIMITS.signOffSteps} sign-off steps.`)
  .describe(
    `The steps a deal needs before it is signed off, in order, such as "Sales manager approves discounts over 10%". At most ` +
      `${PLAYBOOK_LIMITS.signOffSteps}, each one line of 1 to ${PLAYBOOK_LIMITS.itemLength} characters. Replaces the whole list; [] clears it.`,
  );

export const MonthlySalesTarget = z
  .number()
  .min(0)
  .max(PLAYBOOK_LIMITS.target)
  .nullable()
  .describe("The company's monthly revenue target, in its reporting currency (see get_company_settings). null clears it.");

export const Playbook = z.object({
  monthly_sales_target: MonthlySalesTarget,
  product_terms: ProductTerms,
  sign_off_steps: SignOffSteps,
});
export type Playbook = z.infer<typeof Playbook>;

// What a company has until an admin sets something: nothing.
export const EMPTY_PLAYBOOK: Playbook = Object.freeze({ monthly_sales_target: null, product_terms: [], sign_off_steps: [] });

// A change: any of the fields, at least one. strictObject, so an unknown key
// (say, org_id) is an error rather than silently dropped: a company is never
// chosen from input.
export const PlaybookPatch = z
  .strictObject({
    monthly_sales_target: MonthlySalesTarget.optional(),
    product_terms: ProductTerms.optional(),
    sign_off_steps: SignOffSteps.optional(),
  })
  .refine((v) => v.monthly_sales_target !== undefined || v.product_terms !== undefined || v.sign_off_steps !== undefined, {
    message: "Give at least one field to change: monthly_sales_target, product_terms or sign_off_steps.",
  });
export type PlaybookPatch = z.infer<typeof PlaybookPatch>;

// --- Postgres: inside a transaction acting for the company ------------------

export async function readPlaybook(db: Db, orgId: string): Promise<Playbook> {
  const { rows } = await db.query<{ monthly_sales_target: string | null; product_terms: string[]; sign_off_steps: string[] }>(
    "SELECT monthly_sales_target, product_terms, sign_off_steps FROM company_playbook WHERE org_id = $1",
    [orgId],
  );
  const row = rows[0];
  if (!row) return EMPTY_PLAYBOOK;
  return Playbook.parse({
    // numeric comes back as a string, so it keeps every digit; we show it as a number.
    monthly_sales_target: row.monthly_sales_target === null ? null : Number(row.monthly_sales_target),
    product_terms: row.product_terms,
    sign_off_steps: row.sign_off_steps,
  });
}

// Writes the whole row: the current values with the patch applied. The
// INSERT covers a company that has never set its playbook.
export async function writePlaybook(db: Db, orgId: string, patch: PlaybookPatch, userId: string): Promise<Playbook> {
  const next = Playbook.parse({ ...(await readPlaybook(db, orgId)), ...patch });
  await db.query(
    `INSERT INTO company_playbook (org_id, monthly_sales_target, product_terms, sign_off_steps, updated_at, updated_by)
     VALUES ($1, $2, $3, $4, now(), $5)
     ON CONFLICT (org_id) DO UPDATE SET
       monthly_sales_target = EXCLUDED.monthly_sales_target,
       product_terms = EXCLUDED.product_terms,
       sign_off_steps = EXCLUDED.sign_off_steps,
       updated_at = now(),
       updated_by = EXCLUDED.updated_by`,
    [orgId, next.monthly_sales_target, next.product_terms, next.sign_off_steps, userId],
  );
  return next;
}
