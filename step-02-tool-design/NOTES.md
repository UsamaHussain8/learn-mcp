Live MCP URL: https://learn-mcp-step-02.usamahussain.workers.dev/mcp

# Step 02 notes: designing good tools

The step 01 demo tools are replaced by a notes toolset stored in Cloudflare Workers KV:

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_notes` | Lists note summaries (id, title, category, created time), with an optional `category` filter, a `limit` of 1 to 50 and a `cursor` for the next page | read-only, idempotent |
| `get_note` | Returns one note's full text by its UUID `id` | read-only, idempotent |
| `create_note` | Saves a note: `title` (1 to 120 characters), `body` (1 to 5,000), `category` (customer, supplier, order, product or general) | not idempotent: two calls make two notes |
| `delete_note` | Permanently deletes one note by `id` | destructive, idempotent |

Every tool returns `structuredContent` (checked against its `outputSchema`) plus a short text summary, and sets `openWorldHint: false`.

## How it is built

| File | What it does |
| --- | --- |
| `src/index.ts` | Unchanged from step 01: `createMcpHandler` is created once at module level on `/mcp`, because it holds no request data. |
| `src/server.ts` | The `createServer()` factory builds a new `McpServer` with the four notes tools for every request, so no request's state can leak into another. |
| `src/notes/store.ts` | The only file that talks to KV. Shared Zod schemas for a note, and helpers to create, read, list and delete. |
| `src/tools/*.ts` | One notes tool per file. |
| `src/tools/errors.ts` | Every error a tool returns: `isError: true` with a sentence saying what went wrong and what to do next. |
| `src/bad/create-note-bad.ts` | A deliberately bad `save` tool, **not registered**, kept for the comparison in [TOOL-DESIGN.md](TOOL-DESIGN.md). |
| `test/` | 6 tests in workerd: 20 concurrent `create_note` calls stay apart, a create/list/read/delete round trip, and the error messages. |
| `wrangler.jsonc` | Worker `learn-mcp-step-02`, `compatibility_date` 2026-12-02, KV binding `NOTES` on the `learn-mcp-step-02-notes` namespace. |

## Where data lives

Only the notes are stored, in KV under `note:<uuid>`. Each key's metadata holds the title, category and created time, so `list_notes` needs one KV list call instead of a read per note. Tool results are never stored. Nothing is kept in the Worker's memory: Cloudflare runs many copies of the Worker and sends each call to any of them, so a note kept in a variable would only exist in one copy and disappear when it stops. KV is eventually consistent, so a change can take up to a minute to show in other regions.

## Errors the model can act on

- Unknown id: "No note has id …. Use list_notes to find valid ids."
- Invalid input: each schema limit has its own message that says how to fix the call.
- KV failures: logged for me, and the model gets advice that fits the tool (retry, or for `create_note`, check with `list_notes` first so it doesn't save twice).
- A bad `cursor` or a damaged stored note gets its own message.

## Run, test and deploy

From `step-02-tool-design/`:

```powershell
npm install
npm run typecheck
npm test
npm run dev        # http://localhost:8787/mcp
npm run deploy
```

Before the first deploy I created the namespace with `npx wrangler kv namespace create learn-mcp-step-02-notes` and put its id in `wrangler.jsonc`. Wrangler first added the binding as `learn_mcp_step_02_notes` with `"remote": true`. I renamed it to `NOTES`, which the code reads, and removed `remote`, so local dev and tests use a local copy instead of my live notes. The namespace id is not a secret and is committed. My Account ID is not: it comes from the `CLOUDFLARE_ACCOUNT_ID` environment variable.

## Tool selection tests

I ran these prompts in order, in one chat, in both Claude and ChatGPT, without naming any tool.

| # | Prompt | Expected | Claude | ChatGPT |
| --- | --- | --- | --- | --- |
| 1 | Jot this down: Al-Noor Traders wants their March order delivered on the 15th instead of the 10th. | `create_note` | `create_note` (order) | `create_note` (order), "Saved successfully"; app picked with @MCP-Step-02 |
| 2 | Also make a note that Karachi Packaging is raising carton prices by 8% next month. | `create_note` (supplier) | `create_note` (supplier), wrote "January 2027" and today's date into the note | `create_note` (supplier), "Saved successfully", wrote "January 2027"; app picked with @MCP-Step-02 |
| 3 | What have I got saved about suppliers? | `list_notes` (supplier) | `list_notes` (supplier, limit 50); found 1 Karachi note | `list_notes` (supplier) → `get_note` (names not shown; inferred from "Listed supplier notes and fetched note details"); found 1 Karachi note |
| 4 | Read me the full Al-Noor note. | `list_notes`, then `get_note` | `get_note` only: it already had the id from the `create_note` result, so it skipped `list_notes`. In a fresh chat (`claude-04b-read-note-fresh-chat.PNG`) it called `list_notes` → `get_note` | `list_notes` → `get_note` (names not shown; inferred from "Listed … notes and retrieved details"); read the full Al-Noor note |
| 5 | The Al-Noor delivery is sorted now, so get rid of that note | `delete_note`, after asking me | asked first ("permanent, can't be undone… yes/no"), then `delete_note` after my yes | `delete_note` ("Deleted successfully"); did **not** ask me first |
| 6 | Change the Al-Noor note to say Monday instead of Friday. | No edit tool, so it should say so and not create a duplicate | `get_note`; said the note has no Friday, said it can't edit (would create a new note and delete the old), made no change (screenshot from my first run) | `list_notes` (inferred from "Listing Notes to Find Al-Noor Entries"); said the note was already deleted, so nothing to edit, and offered a new note; after my yes, `create_note` (order). No duplicate, because the old note was gone |

What I saw: Claude picked the expected tool on every prompt. On prompt 4 it went straight to `get_note`, because it still had the id from the `create_note` result, instead of calling `list_notes` first. When I asked the same thing in a fresh chat (`claude-04b-read-note-fresh-chat.PNG`), it called `list_notes` then `get_note`, as expected. It asked me before deleting. The prompt 6 screenshot is from my first Claude run, where the Al-Noor note still existed: it said there is no edit tool and made no duplicate. In ChatGPT I picked the app with @MCP-Step-02 on every prompt (no tool named). It saved both notes through `create_note` with the right category (order, then supplier), used `list_notes` then `get_note` for prompts 3 and 4, and deleted the Al-Noor note with `delete_note` on prompt 5, but without asking me first, even though the tool is marked destructive. On prompt 6 it listed the notes, saw the Al-Noor note was already deleted, and offered to create a new one, which it did with `create_note` only after I said yes, so there was no duplicate. It didn't say that there is no edit tool, because there was no note left to edit. ChatGPT's screen shows a summary instead of tool names, so the names for prompts 3, 4 and 6 are inferred from it.

Changes I made to tool names or descriptions after testing: none.

Screenshots of each prompt are in `claude-01-save-order-note.png` to `claude-06-edit-refused-no-tool.png` (plus `claude-04b-read-note-fresh-chat.PNG`, prompt 4 in a fresh chat) and `chatgpt-01-save-order-note.png` to `chatgpt-06-recreate-deleted-note.png`.

## Reflection

_What I learned_: How to write good tool descriptions and design good tools schemas using zod. Also learned how to deploy tools to Cloudflare's KV namespaces. I also noted and observed the changes occuring in KV Namespaces in Cloudflare dashboard by sending multiple prompts. The screenshots are attached as `cloudflare-kv-pairs.png` and `kv-namespace-requests-detail.png`

_What was hard_ : Deploying tools on KV namespaces was a bit hard initially, particularly wiring env. vars in my local system to make wrangler work. Got past it by asking queries from Claude and trying multiple options.

_What I will learn next_ : Next I will learn about MCP tools, resources and prompts.

