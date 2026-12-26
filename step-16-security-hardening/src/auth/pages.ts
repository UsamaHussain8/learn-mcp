import { env } from "cloudflare:workers";
import { describeApp } from "./consent";
import { PAGES } from "./options";

// The three small pages a person sees while connecting Stockroom from Claude or
// ChatGPT: sign in (or create an account), pick a company, and approve access.
// A fourth, /accept-invitation, is where someone an admin invited with
// invite_member joins the company (src/auth/members.ts).
// They are plain HTML plus one script, served by the Worker itself, so there is
// no front-end build in this step. The script talks to Better Auth's endpoints with
// fetch and passes along the signed OAuth query from the page URL (oauth_query),
// which is how Better Auth knows which authorization request to continue.

const SCRIPT_PATH = "/auth/pages.js";
const STYLE_PATH = "/auth/pages.css";

// Only our own script, style and API calls, and no framing, so another site
// can't load the consent page in a hidden frame and trick someone into a click.
const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

function page(title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Stockroom</title>
<link rel="stylesheet" href="${STYLE_PATH}">
<script src="${SCRIPT_PATH}" defer></script>
</head>
<body>
<main>
<h1>Stockroom</h1>
${body}
<p id="message" role="alert"></p>
</main>
</body>
</html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", ...SECURITY_HEADERS } });
}

const SIGN_IN = () => page(
  "Sign in",
  `<form id="sign-in" data-page="sign-in">
<h2 id="heading">Sign in</h2>
<label id="name-field" hidden>Name <input name="name" autocomplete="name" maxlength="100"></label>
<label>Email <input name="email" type="email" autocomplete="email" required maxlength="254"></label>
<label>Password <input name="password" type="password" autocomplete="current-password" required minlength="12" maxlength="128"></label>
<button type="submit" id="submit">Sign in</button>
<p><button type="button" id="toggle" class="link">New here? Create an account</button></p>
</form>`,
);

const SELECT_COMPANY = () => page(
  "Choose a company",
  `<section data-page="select-company">
<h2>Which company is this connection for?</h2>
<p>Your assistant will only see this company's data.</p>
<ul id="companies"></ul>
</section>`,
);

async function consentPage(request: Request): Promise<Response> {
  const app = await describeApp(env.DB, new URL(request.url).searchParams);
  if (!app.known) return page("Unknown app", app.html);
  return page(
    "Allow access",
    `<section data-page="consent">
<h2>Allow access to Stockroom?</h2>
${app.html}
<p>It asks to:</p>
<ul id="scopes"></ul>
<button type="button" id="allow">Allow</button>
<button type="button" id="deny" class="secondary">Deny</button>
</section>`,
  );
}

const ACCEPT_INVITATION = () => page(
  "Accept invitation",
  `<section data-page="accept-invitation">
<h2>Join a company on Stockroom</h2>
<div id="signed-out" hidden>
<p>Sign in with the email address the invitation was sent to.</p>
<form id="sign-in-invite">
<label>Email <input name="email" type="email" autocomplete="email" required maxlength="254"></label>
<label>Password <input name="password" type="password" autocomplete="current-password" required minlength="12" maxlength="128"></label>
<button type="submit">Sign in</button>
</form>
</div>
<div id="signed-in" hidden>
<p>Signed in as <strong id="who"></strong>.</p>
<button type="button" id="accept">Accept invitation</button>
<button type="button" id="sign-out" class="secondary">Use another account</button>
</div>
<p id="done" hidden>You've joined the company. To use it from Claude or ChatGPT, disconnect Stockroom there, connect again and pick this company.</p>
</section>`,
);

const SCRIPT = `"use strict";
// The signed OAuth query Better Auth put on this page's URL. Sending it back
// with each request lets Better Auth continue the right authorization request.
// The accept-invitation page is not part of an authorization request: its
// query is the invitation ID, so it sends no oauth_query.
const oauthQuery = document.querySelector('[data-page="accept-invitation"]') ? "" : location.search.slice(1);
const message = document.getElementById("message");

function show(text) { message.textContent = text; }

// Better Auth signs this page's link and gives it 10 minutes. After that, or if
// the link was changed, every request fails with "invalid_signature".
const EXPIRED = "This sign-in link has expired (links last 10 minutes). Go back to Claude or ChatGPT and click Connect again.";
const expiresAt = Number(new URLSearchParams(location.search).get("exp")) * 1000;
function linkExpired() { return expiresAt > 0 && Date.now() > expiresAt; }

// fetch itself fails (the browser's bare "Failed to fetch") when no answer can be
// read: the network dropped, or the server redirected somewhere this page's
// security policy won't follow. Neither tells the person anything, so we say
// what most likely happened instead.
const OFFLINE = "Couldn't reach Stockroom. Check your connection and try again. If it keeps happening, go back to Claude or ChatGPT and click Connect again.";

async function post(path, body) {
  // Don't send a request we already know will be refused.
  if (oauthQuery && linkExpired()) throw new Error(EXPIRED);
  let response;
  try {
    response = await fetch("/api/auth" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(oauthQuery ? Object.assign({}, body, { oauth_query: oauthQuery }) : body),
    });
  } catch (error) {
    throw new Error(oauthQuery && linkExpired() ? EXPIRED : OFFLINE);
  }
  const data = await response.json().catch(function () { return {}; });
  if (!response.ok) {
    if (data.error === "invalid_signature") throw new Error(EXPIRED);
    throw new Error(data.message || data.error_description || data.error || "Something went wrong (" + response.status + ")");
  }
  return data;
}

// Better Auth answers with the next place to go: the company picker, the
// consent page, or back to Claude or ChatGPT with an authorization code.
function follow(data, fallback) {
  if (data && data.url) location.assign(data.url);
  else show(fallback);
}

function signInPage(form) {
  let creating = false;
  document.getElementById("toggle").addEventListener("click", function () {
    creating = !creating;
    document.getElementById("name-field").hidden = !creating;
    document.getElementById("heading").textContent = creating ? "Create an account" : "Sign in";
    document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
    form.password.autocomplete = creating ? "new-password" : "current-password";
    this.textContent = creating ? "Already have an account? Sign in" : "New here? Create an account";
  });
  form.addEventListener("submit", async function (event) {
    event.preventDefault();
    show("");
    const email = form.email.value.trim();
    const password = form.password.value;
    try {
      const data = creating
        ? await post("/sign-up/email", { name: form.name.value.trim() || email, email: email, password: password })
        : await post("/sign-in/email", { email: email, password: password });
      follow(data, "You're signed in. You can close this tab.");
    } catch (error) { show(error.message); }
  });
}

async function selectCompanyPage() {
  const list = document.getElementById("companies");
  try {
    const response = await fetch("/api/auth/organization/list", { credentials: "same-origin" })
      .catch(function () { throw new Error(OFFLINE); });
    if (!response.ok) throw new Error("Please sign in again.");
    const companies = await response.json();
    companies.forEach(function (company) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = company.name; // textContent, so a company name can't inject HTML
      button.addEventListener("click", async function () {
        try {
          await post("/organization/set-active", { organizationId: company.id });
          follow(await post("/oauth2/continue", { postLogin: true }), "Company chosen.");
        } catch (error) { show(error.message); }
      });
      item.appendChild(button);
      list.appendChild(item);
    });
  } catch (error) { show(error.message); }
}

function consentPage() {
  const params = new URLSearchParams(location.search);
  // What each scope means, in words (src/auth/scopes.ts). An unknown one is shown as it is.
  const meanings = {
    "openid": "Know who you are",
    "profile": "See your name",
    "email": "See your email address",
    "offline_access": "Stay connected until you disconnect it",
    "stockroom:read": "See your company's sales data",
    "stockroom:write": "Save orders, drafts and reports, and, if you are a company admin, send new-order events to a web address",
    "stockroom:admin": "Manage people, settings, policies, imports and approvals, if you are a company admin",
  };
  for (const scope of (params.get("scope") || "").split(" ").filter(Boolean)) {
    const item = document.createElement("li");
    item.textContent = Object.hasOwn(meanings, scope) ? meanings[scope] : scope;
    document.getElementById("scopes").append(item);
  }
  function answer(accept) {
    return async function () {
      try { follow(await post("/oauth2/consent", { accept: accept }), accept ? "Access allowed." : "Access denied."); }
      catch (error) { show(error.message); }
    };
  }
  document.getElementById("allow").addEventListener("click", answer(true));
  document.getElementById("deny").addEventListener("click", answer(false));
}

async function acceptInvitationPage() {
  const invitationId = new URLSearchParams(location.search).get("id") || "";
  if (!invitationId) { show("This invitation link is incomplete. Ask your admin to send it again."); return; }
  let session = null;
  try {
    const response = await fetch("/api/auth/get-session", { credentials: "same-origin" });
    if (response.ok) session = await response.json();
  } catch (error) { show(OFFLINE); return; }
  if (!session || !session.user) {
    document.getElementById("signed-out").hidden = false;
    const form = document.getElementById("sign-in-invite");
    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      show("");
      try {
        await post("/sign-in/email", { email: form.email.value.trim(), password: form.password.value });
        location.reload();
      } catch (error) { show(error.message); }
    });
    return;
  }
  document.getElementById("signed-in").hidden = false;
  document.getElementById("who").textContent = session.user.email; // textContent: no HTML from data
  document.getElementById("accept").addEventListener("click", async function () {
    show("");
    try {
      await post("/organization/accept-invitation", { invitationId: invitationId });
      document.getElementById("signed-in").hidden = true;
      document.getElementById("done").hidden = false;
    } catch (error) { show(error.message); }
  });
  document.getElementById("sign-out").addEventListener("click", async function () {
    try { await post("/sign-out", {}); location.reload(); } catch (error) { show(error.message); }
  });
}

// Say so as soon as the link expires, even if the tab is just left open,
// instead of waiting for the person to submit and fail.
if (oauthQuery && expiresAt > 0) {
  if (linkExpired()) show(EXPIRED);
  else setTimeout(function () { show(EXPIRED); }, Math.min(expiresAt - Date.now() + 1000, 2147483647));
}

const root = document.querySelector("[data-page]");
if (root && root.dataset.page === "sign-in") signInPage(root);
if (root && root.dataset.page === "select-company") selectCompanyPage();
if (root && root.dataset.page === "consent") consentPage();
if (root && root.dataset.page === "accept-invitation") acceptInvitationPage();
`;

const STYLE = `[hidden] { display: none !important; }
body { font-family: system-ui, sans-serif; background: #f6f7f9; color: #1d2330; margin: 0; }
main { max-width: 26rem; margin: 4rem auto; background: #fff; padding: 2rem; border-radius: 12px; box-shadow: 0 1px 4px rgba(0,0,0,.08); }
h1 { font-size: 1.1rem; color: #5a6270; margin: 0 0 1rem; }
h2 { font-size: 1.4rem; margin: 0 0 1rem; }
label { display: block; margin: 0 0 1rem; font-weight: 600; }
input { display: block; width: 100%; box-sizing: border-box; margin-top: .3rem; padding: .6rem; font: inherit; border: 1px solid #c8ccd4; border-radius: 8px; }
button { font: inherit; padding: .6rem 1.2rem; border: 0; border-radius: 8px; background: #1f5eff; color: #fff; cursor: pointer; margin: 0 .5rem .5rem 0; }
button.secondary { background: #e7e9ee; color: #1d2330; }
button.link { background: none; color: #1f5eff; padding: 0; }
ul { list-style: none; padding: 0; }
.warning { border-left: 4px solid #b54708; padding-left: .8rem; }
#message { color: #b42318; min-height: 1.2rem; }
@media (prefers-color-scheme: dark) {
  body { background: #14161a; color: #e6e8ec; }
  main { background: #1d2026; }
  input { background: #14161a; color: inherit; border-color: #3a3f48; }
  button.secondary { background: #2b2f37; color: inherit; }
}
`;

// Answers a request for one of the auth pages or their assets, or returns null.
export async function authPage(request: Request): Promise<Response | null> {
  if (request.method !== "GET") return null;
  switch (new URL(request.url).pathname) {
    case PAGES.signIn:
      return SIGN_IN();
    case PAGES.selectCompany:
      return SELECT_COMPANY();
    case PAGES.consent:
      return consentPage(request);
    case PAGES.acceptInvitation:
      return ACCEPT_INVITATION();
    case SCRIPT_PATH:
      return new Response(SCRIPT, { headers: { "Content-Type": "text/javascript; charset=utf-8", ...SECURITY_HEADERS } });
    case STYLE_PATH:
      return new Response(STYLE, { headers: { "Content-Type": "text/css; charset=utf-8", ...SECURITY_HEADERS } });
    default:
      return null;
  }
}
