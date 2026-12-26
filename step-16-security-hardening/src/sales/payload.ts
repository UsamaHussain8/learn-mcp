import type { ListOrdersResult } from "./shapes";

// Hosts cap a tool result's size: claude.ai and Claude Desktop cut it off at
// roughly 150,000 characters and put a file pointer in its place, which the
// widget then can't read. We keep our own budget below that, with room to
// spare for the text content that travels beside it.
export const MAX_RESULT_CHARS = 130_000;

// The longest a customer or city name may be in a result. list_orders already
// returns at most 50 orders, so with every text field clipped to this a page
// stays far below the budget (about 20 KB in the worst case), however long
// the names stored in the database are.
export const MAX_FIELD_CHARS = 120;

function clip(text: string): string {
  return text.length <= MAX_FIELD_CHARS ? text : `${text.slice(0, MAX_FIELD_CHARS - 1)}…`;
}

/**
 * Makes one page of orders safe to send: clips long names, then checks the
 * whole page against the budget. Rows are never dropped here, because that
 * would break next_cursor (it marks where the last row ended); clipping the
 * text fields is enough to make the budget hold for 50 rows.
 */
export function fitOrdersPage(page: ListOrdersResult): ListOrdersResult {
  const fitted: ListOrdersResult = {
    ...page,
    orders: page.orders.map((o) => ({ ...o, customer: clip(o.customer), city: clip(o.city) })),
  };
  const size = JSON.stringify(fitted).length;
  if (size > MAX_RESULT_CHARS) {
    // Can't happen with 50 clipped rows; if it ever does, fail loudly in tests
    // rather than let a host silently swap the result for a file pointer.
    throw new Error(`list_orders page is ${size} characters, over the ${MAX_RESULT_CHARS} budget.`);
  }
  return fitted;
}
