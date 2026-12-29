import type { McpUiToolResultNotification } from "@modelcontextprotocol/ext-apps";
// Types only: erased at build time, so no server code or Zod lands in the widget.
import type { SalesSummaryResult } from "../../src/sales/shapes";
import { barLabel, currencyOf, formatMoney } from "../shared/format";

// get_sales_summary's result as a chart, drawn as plain SVG (no chart
// library, which would add hundreds of KB to the widget):
// - by month: columns over time, oldest first;
// - by product or customer: ranked horizontal bars with each one's share.
// The colours come from the host's CSS variables (theme.css), so the chart
// follows its light or dark theme. Screen readers get a one-line summary on
// the chart and the full numbers in a visually hidden table.

type ToolResult = McpUiToolResultNotification["params"];
type Row = SalesSummaryResult["rows"][number];

function asSummary(result: ToolResult): SalesSummaryResult | null {
  const v = result.structuredContent as Partial<SalesSummaryResult> | undefined;
  if (!v || !Array.isArray(v.rows) || !v.totals || !v.group_by) return null;
  return {
    currency: currencyOf(v) as SalesSummaryResult["currency"],
    group_by: v.group_by,
    rows: v.rows,
    everything_else: v.everything_else ?? null,
    totals: v.totals,
  };
}

function errorText(result: ToolResult): string {
  return result.content?.find((c) => c.type === "text")?.text || "get_sales_summary failed.";
}

// "2026-03" -> "Mar 2026"
export function monthLabel(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  if (!y || !m) return ym;
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-PK", { month: "short", year: "numeric", timeZone: "UTC" });
}

// Short money for the monthly chart's scale only: 1,250,000 -> "1.3M".
function compact(n: number): string {
  return new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

// Also draws the TaskStatus widget's report, so it asks for no more of a row than it uses.
type ColumnsProps = { rows: Pick<Row, "group" | "revenue">[]; currency: string; axisLabel?: (group: string) => string };
export function MonthColumns({ rows, currency, axisLabel = monthLabel }: ColumnsProps) {
  const width = 640;
  const height = 240;
  const pad = { top: 16, right: 8, bottom: 40, left: 48 };
  const max = Math.max(...rows.map((r) => r.revenue), 1);
  const slot = (width - pad.left - pad.right) / rows.length;
  const barWidth = Math.max(4, slot * 0.7);
  const y = (v: number) => pad.top + (height - pad.top - pad.bottom) * (1 - v / max);
  // Label every month when there are few, every few months when there are many.
  const every = Math.ceil(rows.length / 12);
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="sr-chart" aria-hidden="true" focusable="false">
      {[0, 0.5, 1].map((t) => (
        <g key={t}>
          <line className="sr-grid" x1={pad.left} x2={width - pad.right} y1={y(max * t)} y2={y(max * t)} />
          <text className="sr-axis" x={pad.left - 6} y={y(max * t) + 4} textAnchor="end">
            {compact(max * t)}
          </text>
        </g>
      ))}
      {rows.map((r, i) => {
        const x = pad.left + slot * i + (slot - barWidth) / 2;
        return (
          <g key={r.group}>
            <rect className="sr-bar" x={x} y={y(r.revenue)} width={barWidth} height={y(0) - y(r.revenue)} rx={2}>
              <title>{`${monthLabel(r.group)}: ${formatMoney(r.revenue, currency)}`}</title>
            </rect>
            {i % every === 0 ? (
              <text className="sr-axis" x={x + barWidth / 2} y={height - pad.bottom + 16} textAnchor="middle">
                {axisLabel(r.group)}
              </text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

function RankedBars({ rows, currency }: { rows: Row[]; currency: string }) {
  const width = 640;
  const rowHeight = 28;
  const labelWidth = 200;
  const valueWidth = 150;
  const height = rows.length * rowHeight + 8;
  const max = Math.max(...rows.map((r) => r.revenue), 1);
  const barSpace = width - labelWidth - valueWidth;
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="sr-chart" aria-hidden="true" focusable="false">
      {rows.map((r, i) => {
        const top = i * rowHeight + 4;
        const label = r.group.length > 28 ? `${r.group.slice(0, 27)}…` : r.group;
        return (
          <g key={r.group}>
            <text className="sr-label" x={labelWidth - 8} y={top + 17} textAnchor="end">
              {label}
            </text>
            <rect className="sr-bar" x={labelWidth} y={top + 4} width={Math.max(2, (barSpace * r.revenue) / max)} height={rowHeight - 10} rx={2}>
              <title>{`${r.group}: ${formatMoney(r.revenue, currency)} (${r.share_pct}%)`}</title>
            </rect>
            <text className="sr-axis" x={width - 4} y={top + 17} textAnchor="end">
              {barLabel(r.revenue, r.share_pct, currency)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

export function SalesChart({ toolResult }: { toolResult: ToolResult | null }) {
  if (!toolResult) return <p className="sr-muted">Loading sales…</p>;
  if (toolResult.isError) return <p className="sr-error" role="alert">{errorText(toolResult)}</p>;
  const s = asSummary(toolResult);
  if (!s) return <p className="sr-error" role="alert">The sales summary came back in a shape this chart doesn't understand.</p>;
  if (s.totals.orders === 0 || s.rows.length === 0) return <p className="sr-muted">No sales in that period.</p>;

  const byMonth = s.group_by === "month";
  const title = byMonth ? "Revenue by month" : s.group_by === "product" ? "Top products by revenue" : "Top customers by revenue";
  const top = byMonth ? null : s.rows[0];
  const summary = byMonth
    ? `${title}, ${monthLabel(s.rows[0]!.group)} to ${monthLabel(s.rows[s.rows.length - 1]!.group)}. Total ${formatMoney(s.totals.revenue, s.currency)}.`
    : `${title}. ${top!.group} leads with ${formatMoney(top!.revenue, s.currency)}, ${top!.share_pct}% of ${formatMoney(s.totals.revenue, s.currency)}.`;

  return (
    <figure className="sr-figure">
      <figcaption className="sr-caption">{title}</figcaption>
      <dl className="sr-totals">
        <div>
          <dt>Revenue</dt>
          <dd>{formatMoney(s.totals.revenue, s.currency)}</dd>
        </div>
        <div>
          <dt>Orders</dt>
          <dd>{s.totals.orders.toLocaleString("en-PK")}</dd>
        </div>
        <div>
          <dt>Units</dt>
          <dd>{s.totals.units.toLocaleString("en-PK")}</dd>
        </div>
      </dl>
      <div role="img" aria-label={summary}>
        {byMonth ? <MonthColumns rows={s.rows} currency={s.currency} /> : <RankedBars rows={s.rows} currency={s.currency} />}
      </div>
      {s.everything_else ? (
        <p className="sr-muted">
          Everything else: {s.everything_else.groups} more {s.group_by}
          {s.everything_else.groups === 1 ? "" : "s"}, {formatMoney(s.everything_else.revenue, s.currency)}.
        </p>
      ) : null}
      {/* The same numbers for screen readers. */}
      <table className="sr-visually-hidden">
        <caption>{title}</caption>
        <thead>
          <tr>
            <th scope="col">{byMonth ? "Month" : s.group_by === "product" ? "Product" : "Customer"}</th>
            <th scope="col">Revenue</th>
            <th scope="col">Share</th>
            <th scope="col">Orders</th>
            <th scope="col">Units</th>
          </tr>
        </thead>
        <tbody>
          {s.rows.map((r) => (
            <tr key={r.group}>
              <th scope="row">{byMonth ? monthLabel(r.group) : r.group}</th>
              <td>{formatMoney(r.revenue, s.currency)}</td>
              <td>{r.share_pct}%</td>
              <td>{r.orders}</td>
              <td>{r.units}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
