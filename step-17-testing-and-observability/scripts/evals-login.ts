// Gets a read-only access token for the evals, by signing you in the way
// Claude does: your browser opens, YOU sign in and approve, and the server
// hands the token to this script on your own computer.
//
//   npm run evals:login                the token for npm run evals
//   npm run verify:login -- --as A     the token for npm run verify:oracle, as
//   npm run verify:login -- --as B     the test user of Company A or Company B
//
// It asks for one scope, stockroom:read, so whatever the evals do, this token
// can't change anything. It works for an hour, for the company you pick, and is
// saved in .dev.vars.evals or .dev.vars.verify, both git-ignored. It is never printed.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { parseArgs, parseEnv } from "node:util";
import { SERVER_URL, TOKEN_FILE, VERIFY_TOKEN_FILE } from "./evals-server.ts";

const SCOPE = "stockroom:read";
const WAIT_MINUTES = 5;
const origin = new URL(SERVER_URL).origin;

async function json<T>(response: Response, what: string): Promise<T> {
  if (!response.ok) throw new Error(`${what}: HTTP ${response.status}`);
  return (await response.json()) as T;
}

/** Saves the token, keeping the other company's when there are two. */
function save(as: string | undefined, token: string): string {
  if (!as) {
    writeFileSync(TOKEN_FILE, `# Read-only token for npm run evals. Git-ignored. Made by npm run evals:login.\nEVAL_MCP_TOKEN=${token}\n`);
    return TOKEN_FILE;
  }
  const saved = { ...(existsSync(VERIFY_TOKEN_FILE) ? parseEnv(readFileSync(VERIFY_TOKEN_FILE, "utf8")) : {}), [`VERIFY_TOKEN_${as}`]: token };
  const lines = Object.entries(saved).map(([name, value]) => `${name}=${value}`);
  writeFileSync(VERIFY_TOKEN_FILE, `# Read-only tokens for npm run verify:oracle. Git-ignored. Made by npm run verify:login.\n${lines.join("\n")}\n`);
  return VERIFY_TOKEN_FILE;
}

async function main(): Promise<void> {
  const { as } = parseArgs({ options: { as: { type: "string" } } }).values;
  if (as !== undefined && as !== "A" && as !== "B") throw new Error("--as must be A or B.");

  const meta = await json<{ registration_endpoint: string; authorization_endpoint: string; token_endpoint: string }>(
    await fetch(`${origin}/.well-known/oauth-authorization-server/api/auth`),
    "Reading the server's sign-in details",
  );

  // The page the browser comes back to. 127.0.0.1: only this computer can reach it.
  const state = randomBytes(16).toString("hex");
  let arrived!: (code: string) => void;
  let failed!: (reason: Error) => void;
  const code = new Promise<string>((resolve, reject) => {
    arrived = resolve;
    failed = reject;
  });
  const listener = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") return void response.writeHead(404).end();
    const got = url.searchParams.get("code");
    // state proves this answer belongs to the sign-in we started.
    const ok = got !== null && url.searchParams.get("state") === state;
    response.writeHead(200, { "Content-Type": "text/plain" }).end(ok ? "Signed in. You can close this tab." : "Sign-in did not finish. See the terminal.");
    if (ok) arrived(got);
    else failed(new Error(`Sign-in did not finish (${url.searchParams.get("error") ?? "unexpected answer"}).`));
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (address === null || typeof address === "string") throw new Error("Could not open a local port.");
  const redirect = `http://127.0.0.1:${address.port}/callback`;
  const timer = setTimeout(() => failed(new Error(`Nobody signed in within ${WAIT_MINUTES} minutes. Run it again.`)), WAIT_MINUTES * 60_000);

  try {
    const { client_id } = await json<{ client_id: string }>(
      await fetch(meta.registration_endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "Stockroom evals (read only)", application_type: "native", redirect_uris: [redirect], token_endpoint_auth_method: "none", scope: SCOPE }),
      }),
      "Registering the eval script",
    );

    // PKCE: only the program that made the verifier can swap the code for a token.
    const verifier = randomBytes(32).toString("base64url");
    const authorize = new URL(meta.authorization_endpoint);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: redirect,
      scope: SCOPE,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: SERVER_URL,
    }).toString();

    if (as) console.log(`Sign in as the test user of Company ${as}. If the browser is already signed in as the other user, paste the address into a private window instead.\n`);
    console.log(`Opening your browser to sign in to ${origin}.\nIf it doesn't open, paste this address into it:\n\n${authorize.href}\n`);
    if (process.platform === "win32") execFile("rundll32", ["url.dll,FileProtocolHandler", authorize.href]);
    else execFile(process.platform === "darwin" ? "open" : "xdg-open", [authorize.href], () => {});

    const token = await json<{ access_token: string; expires_in?: number }>(
      await fetch(meta.token_endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", code: await code, redirect_uri: redirect, client_id, code_verifier: verifier, resource: SERVER_URL }),
      }),
      "Getting the token",
    );
    const file = save(as, token.access_token);
    console.log(`Done: a read-only token is saved in ${file}, good for about ${Math.round((token.expires_in ?? 3600) / 60)} minutes.\n${as ? "When both companies are signed in, run: npm run verify:oracle" : "Now run: npm run evals"}`);
  } finally {
    clearTimeout(timer);
    listener.close();
    listener.closeAllConnections();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
