import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/for-tenant";
import { embedderFor } from "../retrieval/embed";
import { MAX_DOCUMENT_CHARACTERS, MAX_RULES, PolicyFormatError, type PolicyDocument, splitPolicy } from "../retrieval/split";
import { embedPolicyDocument, storedPolicyDocument, storePolicyDocument } from "../retrieval/store";
import type { Tenant } from "../tenant/tenant";
import { adminOnly, databaseError, toolError } from "./errors";
import { embeddingError } from "./search-errors";
import { checkWriteLimit } from "../state/rate-limit";

// Lets a company admin add a policy document, or replace one, so
// search_sales_policy can answer from it. One passage per numbered rule
// (src/retrieval/split.ts), embedded through the Worker's AI binding, stored
// for the admin's own company only.
//
// Two calls, like remove_member: the first only shows what would be stored
// and what it would replace; the second, with confirmed: true, does it.
// Replacing deletes the old version's rules, and a person should see that
// first. (Step 16 turns this into an elicitation.)

const Input = z.object({
  file: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,39}\.md$/, { error: "file must be a name like discounts.md: lowercase letters, digits and dashes, ending in .md." })
    .describe("The document's file name, such as discounts.md. Using an existing name replaces that document."),
  content: z
    .string()
    // A generous cap for the transport; the real limit (8,000 characters, 40
    // rules) is checked below with a message that says what to do.
    .max(100_000, { error: `content is far too large. A policy document may have at most ${MAX_DOCUMENT_CHARACTERS} characters.` })
    .describe(
      `The document as Markdown: a title line like "# Discounts", optional lines such as an owner, then one numbered rule ` +
        `per line ("1. ..."). At most ${MAX_RULES} rules and ${MAX_DOCUMENT_CHARACTERS} characters.`,
    ),
  confirmed: z
    .boolean()
    .optional()
    .describe(
      "Leave out on the first call: it stores nothing and shows the rules it found and what they would replace. Set true " +
        "only after the user, in a later message, has confirmed saving them.",
    ),
});

const Output = z.object({
  status: z.enum(["preview", "saved"]),
  document: z.object({
    document_id: z.string(),
    file: z.string(),
    title: z.string(),
    rules: z.array(z.object({ line: z.number().int(), content: z.string() })).describe("Each rule, with the line it will be cited by."),
  }),
  replaces: z
    .object({ title: z.string(), passages: z.number().int() })
    .nullable()
    .describe("The version already stored under this file name, which saving deletes. null if it is new."),
});
type Output = z.infer<typeof Output>;

function asText(out: Output): string {
  const d = out.document;
  const what = `${d.file} ("${d.title}", ${d.rules.length} rule(s))`;
  const old = out.replaces ? ` It replaces the current "${out.replaces.title}" (${out.replaces.passages} rule(s)), which will be deleted.` : "";
  if (out.status === "saved") {
    return `Saved ${what} for your company.${out.replaces ? " The previous version was replaced." : ""} search_sales_policy can now cite it.`;
  }
  const rules = d.rules.map((r) => `- line ${r.line}: ${r.content}`).join("\n");
  return (
    `This would save ${what} for your company. Nothing has been saved yet.${old}\n${rules}\n` +
    "Show the user these rules, ask them to confirm, then call add_policy_document again with the same file and content and confirmed: true."
  );
}

export function registerAddPolicyDocument(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Add a sales policy document to the user's company, or replace one with the same file name, so search_sales_policy " +
        "can answer from it. The document is split into one passage per numbered rule. Always two steps: first call it " +
        "WITHOUT confirmed, which saves nothing and shows the rules and what they would replace. Ask the user to confirm, " +
        "and only after they say yes, in a later message, call it again with the same file and content and confirmed: true. " +
        "Only company admins may use this; for anyone else it returns a 403 Forbidden error.",
      inputSchema: Input,
      outputSchema: Output,
      // Destructive: replacing deletes the previous version's rules.
      // Idempotent: saving the same document twice leaves the same result.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ file, content, confirmed }) => {
      // The write rate limit comes first (src/state/rate-limit.ts), so a
      // refused call changes nothing.
      const limited = await checkWriteLimit(tenant, "add_policy_document");
      if (limited) return limited;
      // The role was read from the membership table on this request.
      if (tenant.role !== "admin") return adminOnly("add or replace policy documents");

      let doc: PolicyDocument;
      try {
        doc = splitPolicy(file, content);
      } catch (err) {
        if (err instanceof PolicyFormatError) return toolError(`${err.message} Nothing was saved.`);
        throw err;
      }
      const document = { document_id: doc.documentId, file: doc.file, title: doc.title, rules: doc.passages };

      if (confirmed !== true) {
        try {
          const replaces = await forTenant(tenant, (db) => storedPolicyDocument(db, tenant.orgId, doc.documentId));
          const out: Output = { status: "preview", document, replaces };
          return { content: [{ type: "text", text: asText(out) }], structuredContent: out };
        } catch (err) {
          return databaseError("add_policy_document", err);
        }
      }

      // Embed first, outside the transaction: if the model fails, nothing changes.
      const embedder = embedderFor(env);
      let vectors: number[][];
      try {
        vectors = await embedPolicyDocument(doc, embedder);
      } catch (err) {
        return embeddingError("add_policy_document", err);
      }

      try {
        // One transaction for the company: read what is replaced, delete it,
        // insert the new version. A search sees the old version or the new
        // one, never a mix, and nothing at all if this fails.
        const replaces = await forTenant(tenant, async (db) => {
          const old = await storedPolicyDocument(db, tenant.orgId, doc.documentId);
          await storePolicyDocument(db, tenant.orgId, doc, vectors, embedder.model, tenant.userId);
          return old;
        });
        console.log(JSON.stringify({ tool: "add_policy_document", orgId: tenant.orgId, userId: tenant.userId, file: doc.file, rules: doc.passages.length, replaced: replaces !== null }));
        const out: Output = { status: "saved", document, replaces };
        return { content: [{ type: "text", text: asText(out) }], structuredContent: out };
      } catch (err) {
        return databaseError("add_policy_document", err);
      }
    },
  );
}
