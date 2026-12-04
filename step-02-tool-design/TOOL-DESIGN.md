# Bad tool design vs good tool design

This step keeps two versions of the same job, saving a note:

- **Good:** `create_note` in [`src/tools/create-note.ts`](src/tools/create-note.ts), registered in the server.
- **Bad:** `save` in [`src/bad/create-note-bad.ts`](src/bad/create-note-bad.ts), written badly on purpose and **not registered**, so the deployed server never offers it.

## Side by side

| | Bad: `save` | Good: `create_note` |
|---|---|---|
| Name | `save`: save what? A note, a file, an order? | `create_note`: a verb and the thing it acts on |
| Description | None | Says what it does, when to use it, and that each call makes a new note |
| Input | One field, `data`, that accepts anything | `title` (1 to 120 characters), `body` (1 to 5,000), `category` from a fixed list with a default |
| Field descriptions | None | Every field says what goes in it, with an example |
| Invalid input | Accepted and stored as "Untitled" | Rejected with a message that says how to fix it |
| Result | `"ok"` | The saved note with its id, as text and structured content |
| Annotations | None, so hosts assume the worst | Not read-only, not destructive, not idempotent |

## Why the good version gets called correctly more often

1. **The model chooses a tool from its name and description only.** It never sees the code. `create_note` plus "use this when the user asks to write down, save or remember something" matches what users say. `save`, with no description, could match any request with "save" in it, or be skipped because the model can't tell what it does.
2. **The schema is the instructions for the arguments.** Separate `title`, `body` and `category` fields, with limits and a fixed list of categories, tell the model exactly what to send. With one `data` field, every call is a guess, so the same request can be sent as a plain string one time and a JSON object the next.
3. **Bad calls are caught, and the model can fix them.** The good tool refuses an empty title or an unknown category and says why, so the model corrects the call and tries again. The bad tool stores whatever arrives, so mistakes become silent bad data.
4. **The result keeps the conversation going.** The good tool returns the note's id, so a later "delete that note" can go straight to `delete_note`. After `"ok"`, the model has nothing to refer back to.
5. **Annotations decide how the host treats the tool.** Without them, Claude and ChatGPT must assume `save` might change or delete things, so they ask the user every time and can't group it with the safe tools.

Precise names, descriptions and schemas are prompts written for the model: they cost a few tokens and save many wrong calls.
