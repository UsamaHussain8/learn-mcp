// WHAT MAY REACH A LOG (step 16). Logs are kept longer, and read by more
// people, than the database, so every error goes through safeLogFields before
// it is logged. Our own log lines name IDs, counts and fixed words only.

// Shapes of secrets that other people's error messages may repeat back.
const SECRETS: [RegExp, string][] = [
  // A password inside an address: postgresql://user:password@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[hidden]@"],
  [/\bBearer\s+[^\s"',;]+/gi, "Bearer [hidden]"],
  // A signed token (JWT), such as our access tokens.
  [/\beyJ[\w-]+\.[\w-]+(?:\.[\w-]*)?/g, "[hidden]"],
  // Keys that announce themselves: webhook, Neon, Stripe, Cloudflare, GitHub.
  [/\b(?:whsec|napi|npg|sk|rk|cfut|cfat|gh[pousr])_[\w+/=-]+/g, "[hidden]"],
  // password=..., "token": "...", api_key: ...
  [/(password|passwd|secret|token|api[_-]?key)(["']?\s*[=:]\s*["']?)[^\s"',;&}]+/gi, "$1$2[hidden]"],
  // Any long run of letters and digits mixed. Our UUIDs have dashes, so they stay readable.
  [/(?=[A-Za-z_+/]*\d)(?=[\d_+/]*[A-Za-z])[A-Za-z0-9_+/]{32,}={0,2}/g, "[hidden]"],
];

/** The text with anything that looks like a password, key or token hidden. */
export function hideSecrets(text: string): string {
  return SECRETS.reduce((t, [shape, instead]) => t.replace(shape, instead), text);
}

/** For logs: secrets and email addresses hidden, and never more than 500 characters. */
export function safeText(text: string): string {
  return hideSecrets(text).replace(/[^\s@"'<>(),;:=]+@[^\s@"'<>(),;:=]+\.[A-Za-z]{2,}/g, "[email]").slice(0, 500);
}

// What a log line says about an error: never row data (book lesson 19.10).
// Postgres puts values in its messages for data and constraint errors
// (SQLSTATE classes 22 and 23, for example "Key (org_id, email)=(...) already
// exists"), so for those only the code and the constraint's name are logged.
// Connection failures and the like carry no rows, so their message is kept,
// with secrets and emails hidden: it's what you need to fix them.
export function safeLogFields(err: unknown): Record<string, string> {
  if (!(err instanceof Error)) return { error: "non-error thrown" };
  const pg = err as Error & { code?: unknown; constraint?: unknown; table?: unknown };
  const code = typeof pg.code === "string" ? safeText(pg.code) : undefined;
  if (code && (code.startsWith("22") || code.startsWith("23") || code === "42501")) {
    const fields: Record<string, string> = { code };
    if (typeof pg.constraint === "string") fields.constraint = pg.constraint;
    if (typeof pg.table === "string") fields.table = pg.table;
    return fields;
  }
  const error = safeText(err.message);
  return code ? { code, error } : { error };
}
