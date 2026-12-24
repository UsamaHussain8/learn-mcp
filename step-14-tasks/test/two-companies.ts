import { env } from "cloudflare:test";
import { withDb } from "../src/db/client";
import { copyDemoCompany } from "../src/db/seed";
import { withTenant } from "../src/db/tenant";
import { type SignedIn, signUpAndConnect } from "./oauth";

// Two companies with the same sample data, for the tenant isolation tests.
// Company B's names and emails are marked (MARK_NAME, MARK_EMAIL), so any of
// B's rows that turn up in company A's answers is easy to spot.
export const MARK_NAME = "Zz-B ";
export const MARK_EMAIL = "zzb-";

export type TwoCompanies = { a: SignedIn; aOrg: string; bOrg: string };

export async function twoCompanies(): Promise<TwoCompanies> {
  const a = await signUpAndConnect("Company A user");
  const b = await signUpAndConnect("Company B user");
  const aOrg = a.claims.org_id as string;
  const bOrg = b.claims.org_id as string;
  await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, aOrg));
  await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, bOrg));
  await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId: bOrg }, async (db) => {
    await db.query("UPDATE customers SET name = $2 || name, email = $3 || email WHERE org_id = $1", [bOrg, MARK_NAME, MARK_EMAIL]);
    await db.query("UPDATE products SET name = $2 || name WHERE org_id = $1", [bOrg, MARK_NAME]);
    await db.query("UPDATE categories SET name = $2 || name WHERE org_id = $1", [bOrg, MARK_NAME]);
  });
  return { a, aOrg, bOrg };
}

// True if anything in value mentions company B's marked rows.
export function mentionsB(value: unknown): boolean {
  const text = JSON.stringify(value);
  return text.includes(MARK_NAME) || text.includes(MARK_EMAIL);
}
