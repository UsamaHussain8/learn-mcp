import { CLEANUP_KEY, dropTestDatabase } from "./database";

// Runs in Node. The database was made in vitest.config.ts (it has to exist
// before the Worker's bindings are set); this deletes it after the last test,
// even when tests fail, so no test branch or database is left behind.
export default function setup(): () => Promise<void> {
  return async () => {
    const saved = process.env[CLEANUP_KEY];
    if (!saved) return;
    delete process.env[CLEANUP_KEY];
    await dropTestDatabase(JSON.parse(saved));
  };
}
