// Every dedicated database's Hyperdrive binding, as declared in cloudflare.config.ts.
// Kept apart from the router (src/db/router.ts) so the Node scripts can read
// it too: scripts/migrate.ts migrates the shared database and every database
// listed here, so no tenant database is ever left behind.
//
// The router only ever opens one of these: a tenants row naming anything else
// is refused, so a bad row can't point a company at some other binding.
// To add a dedicated company: create its database and Hyperdrive config, add
// its binding here and in cloudflare.config.ts, migrate, then run scripts/set-tier.ts.
export const DEDICATED_BINDINGS = ["HYPERDRIVE_DEDICATED_1"] as const;
export type DedicatedBinding = (typeof DEDICATED_BINDINGS)[number];

// "HYPERDRIVE" is the shared database's binding.
export type DatabaseBinding = "HYPERDRIVE" | DedicatedBinding;

// The env-file variable holding the OWNER's direct connection string for a
// database: OWNER_DATABASE_URL for the shared one, and
// OWNER_DATABASE_URL_<binding> for each dedicated one.
export function ownerUrlVariable(binding: DatabaseBinding): string {
  return binding === "HYPERDRIVE" ? "OWNER_DATABASE_URL" : `OWNER_DATABASE_URL_${binding}`;
}
