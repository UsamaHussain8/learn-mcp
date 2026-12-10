// Every failure a tool reports goes through here, so the model always gets
// isError: true with a sentence that says what went wrong and what to do next,
// instead of an exception that ends the call with an opaque protocol error.

export function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

// What reaches the logs about a database error: never row data (book lesson
// 19.10). Postgres puts values in its messages for data and constraint errors
// (SQLSTATE classes 22 and 23, for example "Key (org_id, email)=(...) already
// exists" in the detail, or the value that didn't fit in the message), and
// logs are kept longer and read by more people than the database. So for
// those classes only the code and the constraint's name are logged. Connection
// failures and the like carry no rows, so their message is kept: it's what
// you need to fix them.
export function safeLogFields(err: unknown): Record<string, string> {
  if (!(err instanceof Error)) return { error: "non-error thrown" };
  const pg = err as Error & { code?: unknown; constraint?: unknown; table?: unknown };
  const code = typeof pg.code === "string" ? pg.code : undefined;
  if (code && (code.startsWith("22") || code.startsWith("23") || code === "42501")) {
    const fields: Record<string, string> = { code };
    if (typeof pg.constraint === "string") fields.constraint = pg.constraint;
    if (typeof pg.table === "string") fields.table = pg.table;
    return fields;
  }
  return code ? { code, error: err.message } : { error: err.message };
}

// For a database call that failed: Neon unreachable, a compute waking up, a
// dropped connection. Details go to the Worker's logs (see safeLogFields), and
// the model gets a sentence with no rows, no SQL and no other company's data.
export function databaseError(tool: string, err: unknown) {
  console.error(JSON.stringify({ tool, ...safeLogFields(err) }));
  return toolError(`The sales database couldn't answer ${tool} just now. Try the same call again in a moment.`);
}

// The 403-style answer an admin-only tool gives a member. The role was read
// from the membership table on this very request (src/tenant/tenant.ts), so a
// demoted admin gets this on their next call.
export function adminOnly(what: string) {
  return toolError(
    `403 Forbidden: only company admins can ${what}, and you are a member. Ask an admin of your company to do it, or to make you an admin.`,
  );
}
