import type { App, McpUiToolResultNotification } from "@modelcontextprotocol/ext-apps";
import { useEffect, useMemo, useState } from "react";
// Types only: erased at build time, so no server code or Zod lands in the widget.
import type { ListOrdersArgs, ListOrdersResult, OrderSummaryRow } from "../../src/sales/shapes";
import { currencyOf, formatDate, formatMoney } from "../shared/format";

type ToolResult = McpUiToolResultNotification["params"];
type SortKey = "date" | "total";
type Sort = { key: SortKey; direction: "ascending" | "descending" };

// The filters the model used, without the cursor: the next page must be asked
// for with exactly the same filters, or list_orders refuses the cursor.
function filtersFrom(input: Record<string, unknown> | null): Omit<ListOrdersArgs, "cursor"> {
  const { cursor: _cursor, ...filters } = (input ?? {}) as ListOrdersArgs;
  return filters;
}

// A light check that structuredContent is the page we expect, so a surprise
// shape shows an error rather than a crash.
function asPage(result: ToolResult): ListOrdersResult | null {
  const value = result.structuredContent as Partial<ListOrdersResult> | undefined;
  if (!value || !Array.isArray(value.orders) || typeof value.matching_orders !== "number") return null;
  return {
    currency: currencyOf(value) as ListOrdersResult["currency"],
    orders: value.orders,
    matching_orders: value.matching_orders,
    next_cursor: value.next_cursor ?? null,
  };
}

// The text a failed result carries, for the error message.
function errorText(result: { content?: { type: string; text?: string }[] }): string {
  const text = result.content?.find((c) => c.type === "text")?.text;
  return text || "list_orders failed.";
}

function compare(a: OrderSummaryRow, b: OrderSummaryRow, sort: Sort): number {
  const diff =
    sort.key === "total" ? a.total - b.total : a.order_date.localeCompare(b.order_date) || a.order_id - b.order_id;
  return sort.direction === "ascending" ? diff : -diff;
}

type Props = { app: App | null; toolInput: Record<string, unknown> | null; toolResult: ToolResult | null };

export function OrdersTable({ app, toolInput, toolResult }: Props) {
  const [page, setPage] = useState<ListOrdersResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Which orders this page starts at (1 for the first page), for "21 to 40 of 75".
  const [firstRow, setFirstRow] = useState(1);
  const [loading, setLoading] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  // Server order is newest first; the user can re-sort the page they see.
  const [sort, setSort] = useState<Sort>({ key: "date", direction: "descending" });

  // A new result from the model's own call replaces everything.
  useEffect(() => {
    if (!toolResult) return;
    setFirstRow(1);
    setPageError(null);
    if (toolResult.isError) {
      setPage(null);
      setError(errorText(toolResult));
      return;
    }
    const next = asPage(toolResult);
    setPage(next);
    setError(next ? null : "The orders came back in a shape this table doesn't understand.");
  }, [toolResult]);

  const rows = useMemo(() => (page ? [...page.orders].sort((a, b) => compare(a, b, sort)) : []), [page, sort]);

  async function nextPage() {
    if (!app || !page?.next_cursor) return;
    setLoading(true);
    setPageError(null);
    try {
      // Calls list_orders again through the host, with the same filters and
      // the cursor. The server checks the user's token and company as usual.
      const result = await app.callServerTool({
        name: "list_orders",
        arguments: { ...filtersFrom(toolInput), cursor: page.next_cursor },
      });
      if (result.isError) {
        setPageError(errorText(result));
        return;
      }
      const next = asPage(result as ToolResult);
      if (!next) {
        setPageError("The next page came back in a shape this table doesn't understand.");
        return;
      }
      const start = firstRow + page.orders.length;
      setFirstRow(start);
      setPage(next);
      // Tells the model, quietly, which orders the user is now looking at.
      void app
        .updateModelContext({
          content: [
            {
              type: "text",
              text: `The orders table now shows orders ${start} to ${start + next.orders.length - 1} of ${next.matching_orders}.`,
            },
          ],
        })
        .catch(() => undefined);
    } catch (err) {
      setPageError(`Couldn't load the next page: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }

  function sortBy(key: SortKey) {
    setSort((s) =>
      s.key === key ? { key, direction: s.direction === "ascending" ? "descending" : "ascending" } : { key, direction: "descending" },
    );
  }

  function header(key: SortKey, label: string, numeric = false) {
    const active = sort.key === key;
    return (
      <th scope="col" className={numeric ? "sr-num" : undefined} aria-sort={active ? sort.direction : "none"}>
        <button type="button" className="sr-sort" onClick={() => sortBy(key)}>
          {label} {active ? (sort.direction === "ascending" ? "▲" : "▼") : ""}
        </button>
      </th>
    );
  }

  if (!toolResult) return <p className="sr-muted">Loading orders…</p>;
  if (error) return <p className="sr-error" role="alert">{error}</p>;
  if (!page || page.matching_orders === 0 || page.orders.length === 0) return <p className="sr-muted">No orders match.</p>;

  const lastRow = firstRow + page.orders.length - 1;
  return (
    <div>
      <div className="sr-table-wrap">
        <table className="sr-table">
          <caption>Orders</caption>
          <thead>
            <tr>
              <th scope="col" className="sr-num">Order</th>
              {header("date", "Date")}
              <th scope="col">Customer</th>
              <th scope="col">City</th>
              <th scope="col" className="sr-num">Lines</th>
              <th scope="col" className="sr-num">Units</th>
              {header("total", "Total", true)}
            </tr>
          </thead>
          <tbody>
            {rows.map((o) => (
              <tr key={o.order_id}>
                <th scope="row" className="sr-num">#{o.order_id}</th>
                <td>{formatDate(o.order_date)}</td>
                <td>{o.customer}</td>
                <td>{o.city}</td>
                <td className="sr-num">{o.lines}</td>
                <td className="sr-num">{o.units}</td>
                <td className="sr-num">{formatMoney(o.total, page.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="sr-footer">
        <span className="sr-muted" aria-live="polite">
          {firstRow === 1 && lastRow === page.matching_orders
            ? `${page.matching_orders} of ${page.matching_orders} matching orders`
            : `${firstRow} to ${lastRow} of ${page.matching_orders} matching orders`}
        </span>
        {page.next_cursor ? (
          <button type="button" className="sr-button" onClick={nextPage} disabled={loading} aria-busy={loading}>
            {loading ? "Loading…" : "Next page"}
          </button>
        ) : null}
      </div>
      {pageError ? (
        <p className="sr-error" role="alert">
          {pageError}
        </p>
      ) : null}
    </div>
  );
}
