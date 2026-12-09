# Step 04 notes

Live `/mcp` URL: https://learn-mcp-step-04.usamahussain.workers.dev/mcp

Project defence video: _(add the link here)_

## How sign-in works

1. Claude or ChatGPT calls `/mcp` with no token and gets `401` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
2. That **protected resource metadata** (RFC 9728) says the resource is `.../mcp` and names the authorization server, `.../api/auth`. The client then reads the **authorization server metadata** at `/.well-known/oauth-authorization-server/api/auth`, which lists the authorize, token and JWKS endpoints, S256 PKCE, and `client_id_metadata_document_supported: true`.
3. The client identifies itself with its **Client ID Metadata Document** (CIMD): Claude's is `https://claude.ai/oauth/mcp-oauth-client-metadata` and ChatGPT's is `https://chatgpt.com/oauth/client.json`. Dynamic Client Registration stays on as a fallback for older clients. The user signs in, picks a company if they have more than one, and approves on the consent page.
4. The client gets a short-lived JWT access token, signed with our keys, whose audience is this `/mcp` URL and which carries `org_id`, plus a refresh token. From then on, every `/mcp` call sends that token.

## Design choices and trade-offs

- **Every user has a company.** A first sign-up creates a personal company where the user is `admin`. Later steps serve whole client companies (tenants), so the company is in place from the start, even though each company has one person today. The trade-off is an extra company per sign-up, and companies can only be shared by invitation (not built yet).
- **The company comes from the token, never from a tool.** The user picks the company when they connect, and it goes into the token as `org_id`. No tool takes a company or user ID, so the model can't ask for someone else's data. To switch company, the user reconnects.
- **Notes are keyed by company and user.** Every KV key is `org:<orgId>:user:<userId>:note:<noteId>`, and listing reads only that prefix. Another user's note ID looks exactly like a missing note. The trade-off is that a colleague in the same company can't see my notes either. That's right for personal notes, and shared company data arrives with Neon in step 5.
- **The role is read from D1 on every request, not taken from the token.** The token proves who you are, and D1 decides what you may do right now. A demoted user loses admin tools on their next call, and a removed user gets `403`, even though their token is still valid. The cost is one small D1 read per request.
- **Admin rights are checked in the tool.** `list_company_members` refuses a member with `403 Forbidden: …` as a tool error the model can explain, instead of hiding the tool. The tool list is the same for every user, which keeps it simple and cacheable. The trade-off is that a member can see the tool exists.
- **Short tokens, a 10-minute sign-in link.** The access token is a JWT that `/mcp` checks with our public keys, without a database call. The signed link on the sign-in pages expires after 10 minutes, which is why an old tab showed "expired".
- **D1 is for auth only.** Users, sessions, OAuth clients, companies and members live in D1. Notes stay in KV, and business data moves to Neon in step 5.
- **Email and password sign-in, no email verification yet.** It needs no outside accounts. Addresses aren't verified, which is a known gap. SSO is the optional prompt 9.

## Screenshots, in order

**Sign-in pages** (served by the Worker)

| File | What it shows |
| --- | --- |
| `new-sign-in-page.png` | The Stockroom sign-in page that opens when I click Connect: just Email and Password, with a link to create an account. |
| `create-account-page.png` | The same page after clicking "New here? Create an account": the Name box appears only here, with a link back to sign in. |
| `stockroom-consent-screen.png` | The consent page. The client is `https://claude.ai/oauth/mcp-oauth-client-metadata`, which shows that Claude connected with a Client ID Metadata Document. It says I'll be sent back to `claude.ai` and lists the scopes `openid, profile, email, offline_access`. |

**Connectors**

| File | What it shows |
| --- | --- |
| `claude.png` | Claude's connector list with **Stockroom Step 04** (`learn-mcp-step-04.usamahussain.workers.dev`) next to the step 01, 02 and 03 servers, which are still live. |
| `chatgpt.png` | ChatGPT's plugins: **Stockroom Step 04** added next to steps 01 and 03. |

**My account in Claude**

| File | What it shows |
| --- | --- |
| `claude-01-save-two-notes.png` | `create_note` saves "Karachi Packaging: quote for 1,000 boxes" (customer) and "Lahore Tapes: 8% price increase" (supplier). |
| `claude-02-list-and-read-notes.png` | `list_notes` shows my 2 notes, and `get_note` reads the Karachi note in full. |
| `claude-03-list-company-members.png` | `list_company_members`: my company has 1 member, me, as `admin`. |
| `claude-04-confirm-then-delete.png` | Deleting the Lahore Tapes note. Claude asked me to confirm first, then `delete_note` removed it. |

**The same account in ChatGPT**

| File | What it shows |
| --- | --- |
| `chatgpt-01-sees-claude-note.png` | `list_notes` in ChatGPT shows the Karachi note I saved from Claude. Same user and same company, so the same notes. |
| `chatgpt-02-save-stock-note.png` | Saving "Stock count Monday" (general) from ChatGPT, which makes 2 notes. |

**Back in Claude, and the KV store**

| File | What it shows |
| --- | --- |
| `claude-05-sees-chatgpt-note.png` | Claude now lists "Stock count Monday" too, the note saved from ChatGPT. |
| `kv-namespace.png` | The `learn-mcp-step-04-notes` namespace. Both keys start with `org:<my company id>:…`, so notes are stored per company and user. |

**A second user (Test User) in ChatGPT, in a private window**

| File | What it shows |
| --- | --- |
| `chatgpt-03-delete-approval-prompt.png`, `chatgpt-04-delete-pine-valley-note.png` | Deleting a "Pine Valley Furniture order" note by its ID. ChatGPT asks "Allow ChatGPT to use Stockroom Step 04?" first, because `delete_note` is marked destructive, then deletes it. |
| `chatgpt-05-save-pine-valley-note.png` | Saving "Pine Valley Furniture order" (order) again, with ID `65190824…`. The same picture as `chatgpt-08-test-user-saves-note.png`. |
| `claude-06-members-still-isolated.png` | My company in Claude still has only me as a member. The test user is in their own company, not mine. |
| `claude-07-notes-still-isolated.png` | My notes in Claude are unchanged: no Pine Valley note. |
| `chatgpt-06-test-user-isolation.png` | **Isolation.** The test user has 0 notes, and reading my note by its exact ID (`181140ea…`, "Stock count Monday") returns "No note found". |
| `chatgpt-07-test-user-members.png` | The test user's company has one member, Test User (`testuser@example.com`), as `admin`. |
| `chatgpt-08-test-user-saves-note.png` | The test user saves the Pine Valley order note. |

**The auth database (D1 Studio in the Cloudflare dashboard)**

| File | What it shows |
| --- | --- |
| `d1-database-01.PNG` | The `learn-mcp-step-04-auth` database with Better Auth's tables (user, session, account, organization, member, jwks and the oauth* tables). The `organization` table holds two personal companies, "Usama Hussain's company" and "Test User's company", one created at each sign-up. |
| `d1-database-users.png` | The `user` table: my account and Test User (`testuser@example.com`). `emailVerified` is 0 for both, because email verification isn't built yet. |
| `d1-database-member-table.png` | The `member` table after the demotion: I'm `admin` of my company, and Test User is now `member` of theirs. Each row links one user to one company with a role. |

**The demotion**

| File | What it shows |
| --- | --- |
| `chatgpt-member-denied.png` | Test User, now a `member`, asks ChatGPT to list members. `list_company_members` refuses with "Access denied – 403" because the account has the Member role. No reconnect was needed: the role is read from D1 on every call. |

**Sign-in errors** (tested last, after the demotion)

| File | What it shows |
| --- | --- |
| `stockroom-expired-sign-in.png` | My first expiry test: an old sign-in tab whose link was older than 10 minutes. Before an earlier fix this only said `invalid_signature`. |
| `stockroom-wrong-creds.png` | Signing in with the wrong password: "Invalid email or password". It doesn't say which one was wrong, so nobody can use the page to find out which emails have accounts. |
| `create-account-page-dup-email.png` | Creating an account with my own email, which already has one: "User already exists. Use another email." |
| `stockroom-short-password.png` | Creating an account with an 8-character password. The browser stops it before anything is sent: the password box needs at least 12 characters. |
| `stockroom-duplicate-user.png` | Creating an account with an email that was already registered: refused the same way, "User already exists. Use another email." |
| `weird_error.png` | Before the fix: I left the sign-in page open for more than 10 minutes and then submitted it. It showed only the browser's "Failed to fetch". |
| `sign-in-page-timeout-error.png` | Still before the fix: the expired-link message appeared only after I reloaded the page. |
| `sign-in-auto-expire-message.png` | After the fix: I left the page open without reloading, and the expired-link message appeared on its own when the 10 minutes ran out. |

**What I changed for the expiry.** "Failed to fetch" is the browser's own error when the page gets no answer it can read. The page only checked the link's age when it loaded, which is why a reload showed the right message. Now, in `src/auth/pages.ts`, the page:

- shows the expired message as soon as the 10 minutes run out;
- refuses to send a form whose link has already expired;
- answers any other failed request with "Couldn't reach Stockroom. Check your connection and try again…" in place of "Failed to fetch".

A test in `test/auth.test.ts` checks that both messages are in the page script.

## Demotion test

I demoted Test User from `admin` to `member` in their company with `wrangler d1 execute` (an `UPDATE` on the `member` table; see `d1-database-member-table.png`), without disconnecting or reconnecting ChatGPT.

- **Admin tool:** the very next `list_company_members` call returned `403 Forbidden` (`chatgpt-member-denied.png`). The token was unchanged, so this shows the role comes from D1 on each request, not from the token.
- **Own notes:** reading and saving the user's own notes still worked as a member, because the notes tools need membership, not admin.
- **Removal (deleting the member row):** not tested. The server should answer every `/mcp` call with `403` "You are no longer a member of this company.", and the automated test `test/mcp-auth.test.ts` covers this, but I didn't try it on the live server.

**Reflection**

_What I learned_ : In this chapter I learned how authentication works for an AI app and how it is different from authentication and authorization for browsers. Also, how MCP apps can know how to sign in using the resource metadata documents provided by both the connectors anad the sign in servers, and how OAuth is still helpful in AI apps.
I also learnt how to set up authentication using Better Auth and D1 database for Cloudflare.

_What was hard_ : Grasping the entire flow and mapping it to our usecase was a bit hard as there were a lot of concepts involved.

_What I will learn next_ : Next I will learn how to add users for multiple companies in databases using SQL and Neon.
