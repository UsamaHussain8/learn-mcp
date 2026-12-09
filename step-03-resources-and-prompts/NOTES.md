# Step 03 notes

Live `/mcp` URL: https://learn-mcp-step-03.usamahussain.workers.dev/mcp

## The summarize_notes prompt

`summarize_notes` takes one optional argument, `tag`. Notes don't have free-form tags, so the tag is matched against the note's category (`customer`, `supplier`, `order`, `product` or `general`, in any letter case). An unknown tag is refused with error `-32602` and the list of valid values. Leaving it empty summarizes all notes.

The prompt does no work itself. It returns one user message that tells the model to page through `list_notes` (filtered by the category if a tag was given), read each note's full text from an attached `note://{id}` resource or with `get_note`, and write a summary grouped by category with a separate list of follow-ups. It also tells the model to treat note text as data, not instructions, because notes are written by people.

## Why MCP prompts are rarely used today

- **The person has to find and pick it.** A prompt is user-controlled: it only runs when someone opens the client's slash or attach menu, finds the prompt and fills in its arguments. Most people just type their request, so the prompt is never used.
- **The model can't reach for it.** When a user types "summarize my customer notes", the model can't load `summarize_notes` on its own. The know-how in the prompt is wasted unless the person remembers it exists.
- **Clients show prompts differently, or not at all.** The spec leaves the interface to each client, so a prompt can be a slash command in one app, a menu item in another, and missing in a third. A server can't count on a prompt being seen.
- **It's a one-shot message.** A prompt drops text into the conversation once. It carries no files, no versioned procedure and nothing the model can come back to later in the task.

Prompts are still in the 2026-07-28 spec and aren't deprecated. They're just a weak fit for most jobs.

## How a skill served over MCP (step 10) differs

| | MCP prompt | Skill over MCP |
| --- | --- | --- |
| **Who picks it** | The person, from a menu | The model, from the skill's short description (after the person or their admin approves the server's skills) |
| **When it loads** | The moment the person picks it, as a message in the chat | Only when a task needs it: the model sees a one-line description up front and reads the full instructions (a `skill://` resource) when it decides they apply (progressive disclosure) |
| **What it carries** | One message template with string arguments | Instructions plus optional files, versioned next to the tools they describe |

**Why it works better across clients:** a skill doesn't depend on each client building a menu for it. Any client that supports the Skills over MCP extension shows the model the same skill list, and the model loads the skill when the task calls for it. So a user gets the same playbook in Claude and ChatGPT just by asking for the work in their own words, not by finding the right slash command. Because the server serves the skills, they update with the server and can differ per company (step 10). One caveat: Skills over MCP is still a Beta extension, so check the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) for each client.

## Tool, resource or prompt? A review of the whole server

The rule I used: **the model** decides when to use a tool, **the app or the person** decides which resources to attach, and **the person** picks a prompt. Anything that changes data has to be a tool, because resources and prompts are read-only.

| Feature | Primitive | Why |
| --- | --- | --- |
| `create_note` | Tool | It writes to KV. Only tools may have side effects, and the model has to decide to save when the user says "write this down". Not idempotent (two calls make two notes), and annotated that way. |
| `delete_note` | Tool | It removes data and can't be undone, so it's a tool marked `destructiveHint: true`, which makes hosts ask the person first. |
| `list_notes` | Tool | The model needs to search and page on its own (category filter, `limit`, `cursor`) while it works, for example when running `summarize_notes`. Read-only and annotated that way. |
| `get_note` | Tool | It reads the same data as `note://{id}`, but the model calls it itself, with an id it picked. It's also the way in for clients that don't show resources yet. |
| `note://{id}` (template, `resources/list`, `resources/read`) | Resource | A note is fixed data at a stable address that a person wants to attach on purpose ("use this customer's note"), so the app should be in control, not the model. Listing gives the attach menu, with title, category, size and date. |
| Resource list-changed notice | Part of the resources feature | Not a primitive of its own. It tells listening clients their attach menu may be stale after a create or delete. |
| `summarize_notes` | Prompt | A repeated job that a manager starts on purpose from a menu, with one optional choice (the tag). It does no work itself: it tells the model which tools and resources to use. |

### Overlaps I kept on purpose

- **`get_note` and `note://{id}`** return the same note. The overlap is intended: the tool is the model's path and the resource is the person's path. Clients differ in how they show resources, so the tool keeps the data reachable everywhere.
- **`list_notes` and `resources/list`** both list notes, for the same reason. The tool pages and filters for the model, and the resource list fills the app's menu.

### Suggestions: what should move or change

1. **Move `summarize_notes` to a skill in step 10.** It's a procedure (page, read, group, list follow-ups), which is exactly what skills are for. As a skill the model can use it when someone just asks "summarize my customer notes", instead of only when they find the slash command. Keep the prompt until then, because step 3 asks for it.
2. **Don't turn `create_note` or `delete_note` into anything else.** They change data, so they must stay tools. Delete will need a proper confirmation (elicitation) in step 16.
3. **Page `resources/list` instead of capping it.** It stops at 100 notes without saying so. That's fine for a small notes server, but a client should get a `nextCursor` for the rest once Stockroom has more notes.
4. **From step 4, make every list and read private to the caller.** Today results go out with the SDK's default (`ttlMs: 0`, `cacheScope: "private"`), which is already safe. Once notes belong to a user, the resource read must also check the note is the caller's and answer "not found" if it isn't.

## Testing in Claude, ChatGPT and the MCP Inspector

The live server had 7 notes, at least one in each category: customer (Call back Al-Noor Traders, Al-Noor Traders: wants March order on the 15th, Call back Bilal), order (Al-Noor March order confirmed), supplier (Karachi Packaging raising prices), product (Large cartons running low) and general (Warehouse closed on Friday).

### How each client shows the three primitives

| | Tools | Note resources (`note://{id}`) | `summarize_notes` prompt |
| --- | --- | --- | --- |
| **claude.ai** | Yes. All four tools work, and Claude asks before `delete_note`. | **No.** The notes don't appear under **+ > Plugins** or in Connectors, so a note can't be attached by hand. | **Yes.** "Summarize my notes" appears under **+ > Plugins**. Picking it opens an "Enter prompt inputs" form for the tag, and Claude then attaches the prompt's message as a file named `summarize_notes_text`. |
| **ChatGPT** (plugin "Stockroom MCP Connector Step - 03") | Yes. All four tools work, and ChatGPT asks "Allow ChatGPT to use…" before `delete_note`. | **No.** The **+** menu lists the server only as a plugin, with no notes to attach. | **Not as a prompt.** No "Summarize my notes" command appeared, so I typed "Summarize my notes" as a normal message and ChatGPT did the same job with `list_notes` and `get_note`. |
| **MCP Inspector** | Yes, on the Tools tab. | **Yes.** The Resources tab lists all 7 notes under URIs and the `Note` template under Templates, and reading one returns its Markdown. | **Yes.** The Prompts tab shows "Summarize my notes" and renders the message for each tag. |

So both chat apps reach the same notes through the tools, which is why the tools stayed when resources were added. Only the MCP Inspector shows the resources, so the resource screenshots come from it.

### What each screenshot shows

**Claude (claude.ai)**

| File | What it shows |
| --- | --- |
| `claude.png` | The **+ > Plugins** menu with **Summarize my notes** listed (the prompt), after a delete in the chat above. No notes are listed there as resources. |
| `claude-01-notes-from-both-servers.png`, `claude-02-notes-split-by-server.png` | "List me all the notes saved": with both the step 02 and step 03 connectors on, Claude listed 9 notes, 7 from step 03 and 2 from step 02. It proves each step has its own KV namespace, and it's why later tests ran with the step 02 connector off. |
| `claude-03-list-customer-notes.png` | "List my customer notes": `list_notes` with category customer returns the 3 customer notes. |
| `claude-04-read-karachi-note.png` | "Read the Karachi Packaging note in full": `list_notes` finds the id, then `get_note` returns the full text. |
| `claude-05-prompt-customer-tag.png` | The prompt run with the tag `customer`: Claude follows its steps (filtered `list_notes`, then `get_note` for each of the 3 notes) and writes a summary with a Follow-ups list carrying note ids. |
| `claude-06a-prompt-without-tag.png` to `claude-06c-prompt-without-tag.png` | The prompt run with no tag: all 7 notes read, a summary grouped by all five categories, and a Follow-ups table with note ids. |
| `claude-prompt-tags.png` | The "Enter prompt inputs" form Claude opens for **Summarize my notes**: the prompt's description, and a Tag box whose hint lists the valid categories (customer, supplier, order, product, general). This is the prompt's optional argument as a person sees it. |
| `claude-prompt-invalid-tag.png` | The same form with the invalid tag `products` (the category is `product`): the server refuses it, and claude.ai shows only "Failed to attach prompt. You can try again." instead of the server's message listing the valid tags. |
| `claude-prompt.png` | The `summarize_notes_text` file Claude attached for the no-tag run: the exact message the server's prompt returned. |
| `claude-08-save-product-note.png` | "Save a product note: reorder 500 large cartons…": `create_note` saves it with category product and returns its id. |
| `claude-09-delete-asks-which-note.png` | "Delete the note about reordering large cartons": two notes matched, so Claude asked which one, then `delete_note` removed the new note and kept "Large cartons running low". |

**ChatGPT**

| File | What it shows |
| --- | --- |
| `chatgpt.png` | The **+** menu: the step 01, 02 and 03 servers are listed as plugins only. There are no notes to attach and no "Summarize my notes" prompt. |
| `chatgpt-01-list-all-notes.png`, `chatgpt-02-notes-count-by-category.png` | "List all my notes": `list_notes` returns the 7 notes, and ChatGPT adds a count per category. |
| `chatgpt-03a-customer-notes-summary.png`, `chatgpt-03b-customer-notes-summary.png` | "Summarize my customer notes and list the follow-ups": done with the tools, giving the 3 customer notes and a follow-up list. |
| `chatgpt-04-save-general-note.png` | "Save a general note: stock count on Monday morning": `create_note` saves it, making 8 notes. |
| `chatgpt-05a-delete-needs-approval.png`, `chatgpt-05b-delete-needs-approval.png` | "Delete that note": the first try was declined because the tool needed approval. On the retry, ChatGPT asked "Allow ChatGPT to use Stockroom MCP Connector Step - 03?" for the destructive `delete_note`, and once allowed it deleted the note, back to 7. |
| `chatgpt-06a-summarize-without-prompt.png` to `chatgpt-06c-summarize-without-prompt.png` | "Summarize my notes" typed as a **normal message, not as a prompt**: ChatGPT read every note with the tools and wrote a summary by category with prioritised follow-ups. It wrote "January 2027" although the note only says "from January", a small detail the model added. |

**MCP Inspector (connected to the live `/mcp` URL)**

| File | What it shows |
| --- | --- |
| `mcp-inspector_notes-resources.png` | Resources tab: the 7 notes listed as resources (URIs) plus the `Note` template, with "Warehouse closed on Friday" read through `resources/read` and returned as `text/markdown`. This is the "note attached as a resource" evidence. |
| `mcp-inspector_prompts-without-tags.png` | Prompts tab: `summarize_notes` with no tag renders "Summarize all my notes." and the steps naming `list_notes`, `note://{id}` and `get_note`. |
| `mcp-inspector_prompts-supplier-tag.png` | The same prompt with the tag `supplier`: "Summarize my notes with the category "supplier"", and `list_notes` filtered by supplier. |
| `mcp-inspector_prompts-invalid-tag.png` | An invalid tag: "Prompt Error … tag must be one of: customer, supplier, order, product, general, or left empty." |
| `mcp-inspector_save-note.png` | Tools tab: `create_note` saves "Karachi Packaging raising prices" (supplier) and returns its structured output. |
| `mcp-inspector_list-notes.png` | Tools tab: `list_notes` with category supplier returns that one note. |
| `mcp-inspector_read-note.png` | Tools tab: `get_note` returns "Call back Bilal" with its full text and structured output. (This one is the `get_note` tool; the resource read is in `mcp-inspector_notes-resources.png`.) |

**Cloudflare**

| File | What it shows |
| --- | --- |
| `cloudflare-kv-namespace-step-03.png` | The `learn-mcp-step-03-notes` KV namespace in the Cloudflare dashboard holding the 7 notes as `note:<id>` keys. Step 03 has its own namespace, so step 02's notes are untouched. |


**Reflection**

_What I learned_ : In this step, I learned how MCP is not just about prompts, and how resources are an addition to read-only notes. I also learned how to test an MCP connector using the MCP Inspector and what prompts achieve in an MCP server and a bit on how skills over mcp are replacing prompts.

_What was hard_ : In this step, nothing was particularly hard. I grasped the concepts and completed the task fairly quickly.

_What I will learn next_ : Next I will cover in detail how Skills over MCP work. Also, as of now, the tools are open to everyone. I will learn how to use authentication and authorization to notes and tools so that un-authorized access is curtailed.
