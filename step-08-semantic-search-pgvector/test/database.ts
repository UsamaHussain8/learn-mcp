// Runs in Node, from vitest.config.ts, before any test starts: makes a
// Postgres database that belongs to this test run, and removes it afterwards
// (test/global-setup.ts). The tests talk to a real Postgres, not a mock, so a
// wrong SQL statement fails here instead of in front of a client.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import pg from "pg";

// What test/global-setup.ts needs to delete the database again. Passed through
// process.env because the config and the global setup are loaded separately.
export const CLEANUP_KEY = "STEP08_TEST_DATABASE_CLEANUP";

type Cleanup =
  | { kind: "neon"; projectId: string; branchId: string }
  | { kind: "local"; adminUrl: string; databases: string[] };

// The test run's tenant databases: the shared one, and one dedicated one on
// the same Postgres server, like stockroom_dedicated_1 on the step-08 branch.
export type TestDatabases = { shared: string; dedicated: string };

// The dedicated database's name: the shared one's plus this.
const DEDICATED_SUFFIX = "_dedicated_1";

const NEON_API = "https://console.neon.tech/api/v2";

// Settings come from the environment (CI) or from the git-ignored .dev.vars.test.
// Not from .dev.vars: wrangler dev would hand the Neon API key to the Worker.
function settings(): Record<string, string | undefined> {
  let fromFile: Record<string, string | undefined> = {};
  try {
    fromFile = parseEnv(readFileSync(".dev.vars.test", "utf8"));
  } catch {
    // No .dev.vars.test: fine if the values are in the environment.
  }
  return { ...fromFile, ...process.env };
}

function runName(): string {
  return `step08_test_${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}_${Math.floor(Math.random() * 1e4)}`;
}

async function neon(apiKey: string, path: string, init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(`${NEON_API}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
  });
  if (response.status === 404 && path.startsWith("/projects/")) {
    // Neon answers 404 both for a wrong ID and for a project the key may not
    // see (a key from another account or organization, or one scoped to a
    // different project), so say both.
    throw new Error(
      "Neon says this project doesn't exist for this API key. Check NEON_PROJECT_ID in .dev.vars.test " +
        "(Project settings, Project ID), and that NEON_API_KEY can see that project: " +
        "`npx neonctl projects list --api-key <key>` must list it.",
    );
  }
  if (!response.ok) throw new Error(`Neon API ${init.method ?? "GET"} ${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

// A new branch of your Neon project, made from its default (production)
// branch, which holds no business tables. So every run also proves the
// migrations apply cleanly to a fresh branch.
async function createNeonBranch(apiKey: string, projectId: string): Promise<{ url: string; cleanup: Cleanup }> {
  const created = (await neon(apiKey, `/projects/${projectId}/branches`, {
    method: "POST",
    body: JSON.stringify({ branch: { name: runName().replaceAll("_", "-") }, endpoints: [{ type: "read_write" }] }),
  })) as { branch: { id: string }; connection_uris?: { connection_uri: string }[] };
  const url = created.connection_uris?.[0]?.connection_uri;
  const cleanup: Cleanup = { kind: "neon", projectId, branchId: created.branch.id };
  if (!url) {
    await dropTestDatabase(cleanup, apiKey);
    throw new Error("Neon created the test branch but returned no connection string.");
  }
  return { url, cleanup };
}

// A new database on a Postgres you run yourself.
async function createLocalDatabase(adminUrl: string): Promise<{ url: string; cleanup: Cleanup }> {
  const database = runName();
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${database}`); // name is our own [a-z0-9_], never input
  } finally {
    await admin.end();
  }
  const url = new URL(adminUrl);
  url.pathname = `/${database}`;
  return { url: url.toString(), cleanup: { kind: "local", adminUrl, databases: [database] } };
}

export async function createTestDatabases(): Promise<TestDatabases> {
  const s = settings();
  let made: { url: string; cleanup: Cleanup };
  if (s.TEST_DATABASE_ADMIN_URL) {
    made = await createLocalDatabase(s.TEST_DATABASE_ADMIN_URL);
  } else if (s.NEON_API_KEY && s.NEON_PROJECT_ID) {
    made = await createNeonBranch(s.NEON_API_KEY, s.NEON_PROJECT_ID);
  } else {
    throw new Error(
      "The tests need a real Postgres they can own. Create .dev.vars.test (see .dev.vars.example) and set " +
        "NEON_API_KEY and NEON_PROJECT_ID (a throwaway Neon branch per run) or TEST_DATABASE_ADMIN_URL (a local Postgres).",
    );
  }
  process.env[CLEANUP_KEY] = JSON.stringify(made.cleanup);

  // The dedicated database, made by the same owner on the same server. On a
  // Neon test branch it goes when the branch is deleted; locally it is dropped
  // with the shared one.
  const shared = new URL(made.url);
  const dedicatedName = `${shared.pathname.slice(1)}${DEDICATED_SUFFIX}`.replace(/[^a-z0-9_]/g, "_");
  const owner = await connectWithRetry(made.url);
  try {
    await owner.query(`CREATE DATABASE ${dedicatedName}`); // our own [a-z0-9_] name, never input
  } finally {
    await owner.end();
  }
  if (made.cleanup.kind === "local") {
    made.cleanup.databases.push(dedicatedName);
    process.env[CLEANUP_KEY] = JSON.stringify(made.cleanup);
  }
  const dedicated = new URL(made.url);
  dedicated.pathname = `/${dedicatedName}`;
  return { shared: made.url, dedicated: dedicated.toString() };
}

// A new Neon compute can take a few seconds to accept connections.
export async function connectWithRetry(url: string): Promise<pg.Client> {
  for (let attempt = 1; ; attempt++) {
    const client = new pg.Client({ connectionString: url });
    client.on("error", () => {});
    try {
      await client.connect();
      return client;
    } catch (err) {
      await client.end().catch(() => {});
      if (attempt >= 10) throw err;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}

export async function dropTestDatabase(cleanup: Cleanup, apiKey = settings().NEON_API_KEY): Promise<void> {
  if (cleanup.kind === "neon") {
    if (!apiKey) throw new Error("NEON_API_KEY is needed to delete the test branch.");
    await neon(apiKey, `/projects/${cleanup.projectId}/branches/${cleanup.branchId}`, { method: "DELETE" });
    return;
  }
  const admin = new pg.Client({ connectionString: cleanup.adminUrl });
  await admin.connect();
  try {
    for (const database of cleanup.databases) {
      await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    }
  } finally {
    await admin.end();
  }
}

// The role the Worker signs in as (db/migrations/0005_connector_role.sql).
export const CONNECTOR_ROLE = "stockroom_connector";

// Migration 0005 creates the connector without a password, because the file is
// committed. On your branches you set one by hand; for a test run we set a
// random one here, as the owner, and return the connector's connection string,
// so the Worker under test signs in exactly as it does in production.
export async function connectorUrl(owner: pg.Client, ownerUrl: string): Promise<string> {
  const password = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
  // ALTER ROLE takes no parameters. The password is our own hex, never input.
  await owner.query(`ALTER ROLE ${CONNECTOR_ROLE} WITH LOGIN PASSWORD '${password}'`);
  const url = new URL(ownerUrl);
  url.username = CONNECTOR_ROLE;
  url.password = password;
  return url.toString();
}

// The same role signs in to another database on the same server: roles belong
// to the whole Postgres server, not to one database.
export function sameRoleOn(connectorUrl: string, databaseUrl: string): string {
  const url = new URL(connectorUrl);
  url.pathname = new URL(databaseUrl).pathname;
  return url.toString();
}
