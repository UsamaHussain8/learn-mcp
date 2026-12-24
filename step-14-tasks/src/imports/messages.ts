import { z } from "zod";
import { TenantEnvelopeSchema } from "../tenant/names";

// What bulk_import_orders puts on the learn-mcp-step-14-order-imports queue,
// and what the queue consumer (instruction 5) reads back. One Zod schema for
// both sides: the producer builds messages that pass it, and the consumer
// checks every message against it again, because a message is input too.

/** The header every import CSV must start with, in this order. */
export const IMPORT_COLUMNS = ["order_ref", "order_date", "customer", "product", "quantity"] as const;

export const IMPORT_LIMITS = {
  /** The most data rows (order lines) in one import. */
  maxRows: 2000,
  /** The most characters of CSV text in one call. It passes through the model's context. */
  maxChars: 200_000,
  /** The most characters on one line, so one message stays far below Queues' 128 KB. */
  maxLineChars: 1000,
  /** Rows per queue message. An order's lines always travel together, so a message may hold fewer. */
  rowsPerMessage: 50,
} as const;

// One CSV data row, as text, exactly as it was in the file. The consumer
// validates the values (date, customer, product, quantity) and records a
// failed row with a reason instead of rejecting the whole import.
export const ImportRowSchema = z.object({
  // The row's line number in the file, counting the header as line 1, so it
  // matches what the user sees in a spreadsheet.
  row: z.number().int().min(2),
  // The row's values, in IMPORT_COLUMNS order. A row with a missing or extra
  // column keeps what it had, and the consumer reports it as failed.
  values: z.array(z.string().max(IMPORT_LIMITS.maxLineChars)).max(20),
});

export type ImportRow = z.infer<typeof ImportRowSchema>;

export const ImportMessageSchema = z.object({
  // The step 7 tenant envelope: the company and the person the work is for,
  // and the request that started it. IDs only, never a token or a role.
  tenant: TenantEnvelopeSchema,
  importId: z.uuid(),
  // This message's number within the import, from 1, for the logs.
  part: z.number().int().min(1),
  rows: z.array(ImportRowSchema).min(1).max(IMPORT_LIMITS.rowsPerMessage),
});

export type ImportMessage = z.infer<typeof ImportMessageSchema>;
