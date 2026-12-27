import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { withTenant } from "../src/db/tenant";
import { readImport, recordImport } from "../src/imports/store";
import { readRun, recordRun } from "../src/reports/store";

// "The newest" must be right even for two rows made in the same second. CI
// found this in step 17: both queries also return created_at as text cut to
// whole seconds, and a bare "ORDER BY created_at" sorts by that text, not by
// the column. Here the rows are 100 ms apart and the newest is in the middle,
// so no order the database happens to pick can pass by luck. An index on
// created_at would hand the rows over already sorted and hide the mistake, so
// indexes are off for these reads.

const TIMES = [100, 300, 500, 400, 200].map((ms) => `2026-12-01T10:00:00.${ms}Z`);
const NEWEST = 2;
const USER = "newest-first-user";

const asOwner = <T>(orgId: string, work: (db: Db) => Promise<T>) =>
  withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, async (db) => {
    // LOCAL: for this transaction only.
    await db.query("SET LOCAL enable_indexscan = off");
    await db.query("SET LOCAL enable_bitmapscan = off");
    return work(db);
  });

describe("the newest row, among several from the same second", () => {
  it("is the import that get_import_status shows", async () => {
    const orgId = `newest-${crypto.randomUUID()}`;
    const ids = TIMES.map(() => crypto.randomUUID());
    const newest = await asOwner(orgId, async (db) => {
      for (const [i, importId] of ids.entries()) {
        await recordImport(db, orgId, { importId, startedBy: USER, rowsTotal: 1, messagesTotal: 1 });
        await db.query("UPDATE imports SET created_at = $3 WHERE org_id = $1 AND import_id = $2", [orgId, importId, TIMES[i]]);
      }
      return readImport(db, orgId, USER, null);
    });
    expect(newest?.import_id).toBe(ids[NEWEST]);
  });

  it("is the report that get_report_status shows", async () => {
    const orgId = `newest-${crypto.randomUUID()}`;
    const ids = TIMES.map(() => crypto.randomUUID());
    const newest = await asOwner(orgId, async (db) => {
      for (const [i, reportId] of ids.entries()) {
        await recordRun(db, orgId, { reportId, requestedBy: USER, year: 2026 });
        await db.query("UPDATE report_runs SET created_at = $3 WHERE org_id = $1 AND report_id = $2", [orgId, reportId, TIMES[i]]);
      }
      return readRun(db, orgId, USER, null);
    });
    expect(newest?.report_id).toBe(ids[NEWEST]);
  });
});
