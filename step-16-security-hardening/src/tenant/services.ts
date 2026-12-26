// SERVICE IDENTITIES (step 16): who background work runs as when no person is
// behind it (AGENTS.md, "Authority at run time"). Each has
// - an id, for messages and logs. The dot makes it impossible as a user ID, and
//   it is a member of no company, so every check of a person's role refuses it:
//   it can't import, approve, or do anything else a person may.
// - a database role of its own (db/migrations/0019), which can touch only the
//   tables and columns its one job needs. forService (src/db/for-tenant.ts)
//   switches to it, so Postgres refuses the rest even if our code has a bug.
//
// Work that acts FOR a person never uses these. It carries that person's
// tenant envelope and re-checks their rights right before it writes or sends.

export type Service = { readonly id: string; readonly dbRole: string };

export const SERVICES = {
  /** Finds saved events and marks them published. Can read no orders or customers. */
  events: { id: "service.events", dbRole: "stockroom_events" },
  /** Writes down which import lines failed, or that an import was stopped. Can save no order. */
  importRecords: { id: "service.import-records", dbRole: "stockroom_import_records" },
  /** Writes down how a report run ended. Can read, save or publish no report. */
  reportRecords: { id: "service.report-records", dbRole: "stockroom_report_records" },
} as const satisfies Record<string, Service>;
