import { plain } from "../text";

// What the consent page says about the app asking for access (step 16).
//
// An app chooses its own name, so "Claude wants access" proves nothing. What
// can be checked is where the app's identity comes from:
// - A discovered app: its ID is an https address, and the sign-in library read
//   the app's name FROM that address. Whoever runs that site vouches for it.
// - Any other app registered itself, and typed whatever name it liked.
// The page is built here, on the server, from what D1 says about the app.
// The link only says which app and where the answer goes, and the library
// refuses an Allow click if that link was changed.

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Someone else's text for our page: one line, no invisible characters, not long, never HTML. */
const show = (text: string, max = 100): string => `<strong>${escapeHtml(plain(text, max))}</strong>`;

function parse(url: string | null): URL | null {
  try {
    return url ? new URL(url) : null;
  } catch {
    return null;
  }
}

// Addresses that mean "this computer" (loopback). URL has already turned forms
// such as 127.1 into 127.0.0.1.
function isThisComputer(url: URL): boolean {
  const host = url.hostname;
  return host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** The part of the consent page about the app, as HTML. known is false for an app that isn't in our database. */
export async function describeApp(db: D1Database, query: URLSearchParams): Promise<{ html: string; known: boolean }> {
  const clientId = query.get("client_id") ?? "";
  const app = await db
    .prepare('SELECT "name", "clientDiscoveryId" AS "discovery" FROM "oauthClient" WHERE "clientId" = ?')
    .bind(clientId)
    .first<{ name: string | null; discovery: string | null }>();
  if (!app) {
    return { known: false, html: '<p class="warning">Stockroom doesn\'t know this app. Go back to it and connect again.</p>' };
  }

  const name = show(app.name || "an app with no name");
  const source = app.discovery ? parse(clientId) : null;
  const who =
    source?.protocol === "https:"
      ? `<p>${name} wants to use Stockroom as you.</p>
<p>Its identity comes from ${show(source.host, 253)}. Allow it only if you know that site.</p>`
      : `<p>An app that calls itself ${name} wants to use Stockroom as you.</p>
<p class="warning">It chose that name itself, and Stockroom hasn't checked who made it. Allow it only if you started this connection yourself, just now.</p>`;

  const redirect = parse(query.get("redirect_uri"));
  const back = redirect ? `<p>After you allow it, you'll be sent back to ${show(redirect.host || redirect.protocol, 253)}.</p>` : "";
  const local =
    redirect && isThisComputer(redirect)
      ? '<p class="warning">That is a program on this computer, not a website, and Stockroom can\'t tell which one. Continue only if you just started connecting from a program you trust.</p>'
      : "";
  return { known: true, html: who + back + local };
}
