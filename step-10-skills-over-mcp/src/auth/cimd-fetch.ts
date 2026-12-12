import { validateClientIdUrl } from "@better-auth/cimd";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// How long a client's metadata document may take before we give up. Claude
// waits 10 seconds for the whole sign-in step, so stay well inside that.
const FETCH_TIMEOUT_MS = 5_000;

// The network transport the CIMD plugin uses to fetch a client's Client ID
// Metadata Document (for example https://chatgpt.com/oauth/client.json) and any
// jwks_uri it names. Better Auth ships one for Node.js only, so on Workers we
// provide our own.
//
// The plugin asks a transport to resolve DNS once, refuse private addresses and
// pin the connection, which guards a server on a private network against
// server-side request forgery. A Worker can't do that: fetch() hides DNS and the
// peer address. What makes this acceptable on Workers is that a Worker has no
// private network to reach. Its fetch() leaves from Cloudflare's edge, so a
// hostname that resolves to 10.x, 127.0.0.1 or a cloud metadata address reaches
// nothing of ours. We still do every check we can do here:
// - only GET and HEAD, the two methods the plugin uses;
// - only https URLs on a public host name (the plugin's own validator);
// - never follow redirects: a 3xx comes back to the plugin, which rejects it,
//   while 304 Not Modified passes through so a cached document can be revalidated;
// - a hard timeout.
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const request = new Request(input, init);
  if (request.method !== "GET" && request.method !== "HEAD") {
    throw new TypeError(`CIMD fetch refused: method ${request.method} is not allowed`);
  }
  const problem = validateClientIdUrl(request.url);
  if (problem) {
    throw new TypeError(`CIMD fetch refused: ${problem}`);
  }

  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  return fetch(request.url, {
    method: request.method,
    headers: request.headers, // keeps If-None-Match, so the origin can answer 304
    redirect: "manual",
    signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
  });
};
