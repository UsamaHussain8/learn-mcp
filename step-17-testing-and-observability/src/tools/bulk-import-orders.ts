import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { confirmAction } from "../confirm/confirm";
import { confirmationToken, HOW_TO_CONFIRM, orConfirmation } from "../confirm/shapes";
import { forTenant } from "../db/for-tenant";
import { batchByOrder, fingerprintOf, parseImportCsv } from "../imports/csv";
import { IMPORT_COLUMNS, IMPORT_LIMITS, type ImportMessage, ImportMessageSchema } from "../imports/messages";
import { lastImportedOn, markImportFailed, recordImport } from "../imports/store";
import { checkWriteLimit } from "../state/rate-limit";
import { inSpan, whose } from "../spans";
import { tenantEnvelope } from "../tenant/names";
import type { Tenant } from "../tenant/tenant";
import { adminOnly, databaseError, safeLogFields, toolError } from "../answers/errors";
import { needsAdmin } from "./scopes";

// bulk_import_orders (step 12): hands a CSV of orders to Cloudflare Queues
// and answers straight away with an import ID. The Worker's queue consumer
// saves the orders in the background, and get_import_status reports progress.
// The tool itself never writes an order: it records the import, sends the
// rows, and returns. Long work never runs inside one tool call.

const HEADER = IMPORT_COLUMNS.join(",");

export const BulkImportOrdersInput = z
  .object({
    csv: z
      .string()
      // Looser than IMPORT_LIMITS.maxChars on purpose: a file a little too big
      // gets parseImportCsv's message, which says how to fix it.
      .max(1_000_000)
      .describe(
        `The orders as CSV text. The first line must be exactly: ${HEADER}. Then one line per order line: ` +
          "order_ref is the order's reference in the customer's old system (lines with the same order_ref become one order, " +
          "at most 50 lines each; the reference has at most 64 characters), order_date is YYYY-MM-DD, customer is the customer's email or exact name, product is the " +
          `exact product name, quantity is a whole number from 1 to 10,000. At most ${IMPORT_LIMITS.maxRows} lines and ` +
          `${IMPORT_LIMITS.maxChars.toLocaleString("en-US")} characters.`,
      ),
    confirmation_token: confirmationToken,
  })
  // Unknown keys (a company, a user) are refused, never ignored: the company
  // always comes from the verified token.
  .strict();

export const BulkImportOrdersOutput = orConfirmation(z.object({
  import_id: z.uuid().describe("Pass this to get_import_status to follow the import."),
  status: z.literal("queued"),
  rows: z.number().int().describe("Order lines queued."),
  orders: z.number().int().describe("Distinct order_ref values (orders) in the file."),
  messages: z.number().int().describe("Queue messages the rows were sent in."),
}));

// Queues takes at most 100 messages and 256 KB per sendBatch call. A message
// is at most about 50 KB (50 rows of up to 1,000 characters), so cut the
// sends by size too, with room to spare.
const MAX_MESSAGES_PER_SEND = 100;
const MAX_BYTES_PER_SEND = 200_000;

function sendGroups(messages: ImportMessage[]): ImportMessage[][] {
  const groups: ImportMessage[][] = [];
  let current: ImportMessage[] = [];
  let bytes = 0;
  for (const m of messages) {
    const size = new TextEncoder().encode(JSON.stringify(m)).byteLength;
    if (current.length > 0 && (current.length === MAX_MESSAGES_PER_SEND || bytes + size > MAX_BYTES_PER_SEND)) {
      groups.push(current);
      current = [];
      bytes = 0;
    }
    current.push(m);
    bytes += size;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

export function registerBulkImportOrders(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from a CSV file",
      description:
        "Import many past orders at once from CSV text, for example a new customer's order history from their old system. " +
        "It checks the file's header and size, queues the lines for background processing, and returns an import_id " +
        "right away: the orders are NOT saved yet when it returns. Then call get_import_status with that import_id to " +
        "see how many lines were saved, which failed and why, and when it has finished. Lines with an unknown customer " +
        "or product, a bad date or quantity are reported as failed; the rest are still saved. Use create_order instead " +
        "for one order. Only company admins can import. " +
        HOW_TO_CONFIRM +
        " Each call starts a new import, so don't call it again for the " +
        "same file unless the user asks: check get_import_status instead.",
      inputSchema: BulkImportOrdersInput,
      outputSchema: BulkImportOrdersOutput,
      scopeChallenge: needsAdmin,
      // Not read-only: it records an import and leads to new orders. Not
      // destructive: it only adds, never changes or removes an order. Not
      // idempotent: the same file sent twice is two imports. Closed world:
      // it only touches this company's own data.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ csv, confirmation_token }, ctx) => {
      // The write rate limit first (step 11), so a refused call changes nothing.
      // A whole import counts as one call: the rows are paced by the queue.
      const limited = await checkWriteLimit(tenant, "bulk_import_orders");
      if (limited) return limited;
      // The role was read from the membership table on this request. The
      // consumer checks it again before it saves anything, because the person
      // may be removed or demoted while the import waits on the queue.
      if (tenant.role !== "admin") return adminOnly("import orders");

      const parsed = parseImportCsv(csv);
      if (!parsed.ok) return toolError(`Nothing was imported. ${parsed.error}`);
      const batched = batchByOrder(parsed.rows);
      if (!batched.ok) return toolError(`Nothing was imported. ${batched.error}`);

      const orders = new Set(parsed.rows.map((r) => (r.values[0] ?? "").trim().toLowerCase() || `row:${r.row}`)).size;
      const fingerprint = await fingerprintOf(parsed.rows);
      let before: string | null;
      try {
        before = await forTenant(tenant, (db) => lastImportedOn(db, tenant.orgId, fingerprint));
      } catch (err) {
        return databaseError("bulk_import_orders", err);
      }
      const summary =
        (before ? `CAREFUL: This file was already imported on ${before} (UTC). Importing it again saves its orders a second time. ` : "") +
        `Import ${parsed.rows.length} order lines, up to ${orders} new orders, into your company. Lines with a mistake are skipped and reported. ` +
        "Imported orders can't be removed here, and importing the same file twice saves its orders twice.";
      // Another word for a repeat: a sentence is easy to skim past, but nobody
      // can type this one without noticing.
      const word = before ? "IMPORT AGAIN" : "IMPORT";
      const decision = await confirmAction(ctx, tenant, { tool: "bulk_import_orders", args: { csv }, summary, word }, confirmation_token);
      if (decision.state === "stop") return decision.result;
      if (decision.state === "preview") return { content: [{ type: "text", text: decision.text }], structuredContent: { confirmation: decision.confirmation } };

      const importId = crypto.randomUUID();
      const envelope = tenantEnvelope(tenant);
      // Built through the schema, so the producer can never send a message the
      // consumer would refuse.
      const messages = batched.batches.map((rows, i) => ImportMessageSchema.parse({ tenant: envelope, importId, part: i + 1, rows }));

      // Record the import BEFORE sending, so a message can never arrive for
      // an import the consumer can't find.
      try {
        await forTenant(tenant, (db) =>
          recordImport(db, tenant.orgId, {
            importId,
            startedBy: tenant.userId,
            rowsTotal: parsed.rows.length,
            messagesTotal: messages.length,
            fingerprint,
          }),
        );
      } catch (err) {
        return databaseError("bulk_import_orders", err);
      }

      try {
        for (const group of sendGroups(messages)) {
          const facts = { ...whose(tenant), "messaging.destination.name": env.ORDER_IMPORTS_QUEUE, "messaging.batch.message_count": group.length, "stockroom.import_id": importId };
          await inSpan("queue.send", facts, () => env.ORDER_IMPORTS.sendBatch(group.map((body) => ({ body, contentType: "json" as const }))));
        }
      } catch (err) {
        // Some messages may be on the queue already. Marking the import failed
        // makes the consumer skip all of them, so none of it is half-saved.
        console.error(JSON.stringify({ event: "import_queue_failed", importId, orgId: tenant.orgId, requestId: tenant.requestId, ...safeLogFields(err) }));
        await forTenant(tenant, (db) =>
          markImportFailed(db, tenant.orgId, importId, "The rows couldn't be put on the import queue. Nothing was saved; start the import again."),
        ).catch((e: unknown) => console.error(JSON.stringify({ event: "import_mark_failed", importId, orgId: tenant.orgId, requestId: tenant.requestId, ...safeLogFields(e) })));
        return toolError("The import couldn't be queued just now, so nothing will be saved. Try the same call again in a moment.", "failed", "queue");
      }

      console.log(JSON.stringify({ event: "import_queued", importId, orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId, rows: parsed.rows.length, messages: messages.length }));
      const result = { import_id: importId, status: "queued" as const, rows: parsed.rows.length, orders, messages: messages.length };
      return {
        content: [
          {
            type: "text" as const,
            text:
              `Import ${importId} is queued: ${result.rows} order lines (${orders} orders) in ${result.messages} batches. ` +
              "Nothing is saved yet; it runs in the background. Call get_import_status with this import_id to follow it.",
          },
        ],
        structuredContent: result,
      };
    },
  );
}
