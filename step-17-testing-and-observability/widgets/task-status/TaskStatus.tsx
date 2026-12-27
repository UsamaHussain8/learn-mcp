/*
 * The TaskStatus widget: a sales report's progress, then the report.
 *
 * generate_sales_report opens it. What the host sends next depends on the client:
 *
 * - With MCP Tasks, the call is a task, and the host sends the tool result
 *   only when the task is completed. MCP Apps has no message for a task's
 *   progress, and doesn't tell the widget the task's ID.
 * - Without MCP Tasks, the result arrives at once, with a report_id and the
 *   run's status so far.
 *
 * So in both cases the widget asks get_report_status itself, through the host
 * (App.callServerTool, see OrderForm for the path of such a call). The server
 * answers from the same run the task is made of, and only with the signed-in
 * user's own reports. Until the widget knows the report's ID it asks for the
 * newest one, and takes it only if it is for the years this call asked for
 * and was started just now. The tool result, when it comes, always wins.
 *
 * It stops asking once the report is saved or the run has ended, while the
 * page is hidden, and after a while in any case.
 */
import type { App, McpUiToolResultNotification } from "@modelcontextprotocol/ext-apps";
import { useEffect, useRef, useState } from "react";
// Types only: erased at build time, so no server code or Zod lands in the widget.
import type { ReportStatus } from "../../src/reports/shapes";
import { MonthColumns, monthLabel } from "../sales-chart/SalesChart";
import { currencyOf, formatDate, formatMoney } from "../shared/format";

type ToolResult = McpUiToolResultNotification["params"];
type CallResult = { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: unknown };
type Summary = NonNullable<ReportStatus["summary"]>;

const POLL_MS = 3_000;
const STOP_AFTER_MS = 20 * 60_000;
const MAX_FAILURES = 5;
// How long before the widget opened its report may have been started. Allows
// for a slow start and for a computer whose clock is a little off.
const JUST_NOW_MS = 2 * 60_000;

function asReport(result: CallResult | null): ReportStatus | null {
  const v = result?.structuredContent as Partial<ReportStatus> | undefined;
  return !result?.isError && v && typeof v.report_id === "string" && typeof v.year === "number" ? (v as ReportStatus) : null;
}

function errorText(result: CallResult): string {
  return result.content?.find((c) => c.type === "text")?.text || "The report couldn't be started.";
}

/** Nothing more to wait for: the numbers are here, or the run ended without any. */
const settled = (r: ReportStatus | null) => r !== null && (r.summary !== null || r.finished);

/** Whether the user's newest report is the one this call started. */
function isThisCall(r: ReportStatus, input: Record<string, unknown>, openedAt: number): boolean {
  const year = typeof input.year === "number" ? input.year : new Date().getUTCFullYear();
  const last = typeof input.to_year === "number" ? input.to_year : year;
  return r.year === year && (r.to_year ?? r.year) === last && Date.parse(r.created_at) >= openedAt - JUST_NOW_MS;
}

type Props = { app: App | null; toolInput: Record<string, unknown> | null; toolResult: ToolResult | null; toolCancelled: boolean };

export function TaskStatus({ app, toolInput, toolResult, toolCancelled }: Props) {
  const [openedAt] = useState(() => Date.now());
  const [polled, setPolled] = useState<ReportStatus | null>(null);
  const [trouble, setTrouble] = useState<string | null>(null);
  // Goes up when the user presses "Check again": starts a new round of asking.
  const [round, setRound] = useState(0);
  const [checking, setChecking] = useState(false);
  // The last round that was answered, so a round never asks again once it is over.
  const answered = useRef(0);

  const fromHost = asReport(toolResult);
  // The poll's answer is the newer one, but only if it is about the same report.
  const report = polled && (!fromHost || polled.report_id === fromHost.report_id) ? polled : fromHost;
  const failed = toolResult?.isError ? errorText(toolResult) : null;
  const known = report?.report_id ?? null;
  const knownRef = useRef(known);
  knownRef.current = known;

  // Ready to ask: we know which report, or at least what was asked for.
  const canAsk = app !== null && (known !== null || toolInput !== null);
  const waiting = canAsk && !failed && !toolCancelled && !settled(report);

  useEffect(() => {
    if (!app || (!waiting && round === answered.current)) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const startedAt = Date.now();

    const ask = async () => {
      if (Date.now() - startedAt > STOP_AFTER_MS) {
        setChecking(false);
        return setTrouble("This is taking longer than usual, so the card has stopped checking.");
      }
      if (document.hidden) return next();
      const id = knownRef.current;
      try {
        const answer = (await app.callServerTool({ name: "get_report_status", arguments: id ? { report_id: id } : {} })) as CallResult;
        if (stopped) return;
        const now = asReport(answer);
        // An error with no ID yet only means the run isn't recorded so far.
        if (!now && id) throw new Error(errorText(answer));
        failures = 0;
        answered.current = round;
        setTrouble(null);
        if (now && (id || isThisCall(now, toolInput ?? {}, openedAt))) {
          setPolled(now);
          if (settled(now)) return setChecking(false);
        }
      } catch {
        if (stopped) return;
        // One lost call is normal; keep what is on screen and try again.
        if (++failures >= MAX_FAILURES) {
          setChecking(false);
          return setTrouble("The report's status can't be read just now. The report itself carries on.");
        }
      }
      next();
    };
    const next = () => {
      if (!stopped) timer = setTimeout(ask, POLL_MS);
    };
    // A press on the button asks at once; otherwise give the run a moment.
    timer = setTimeout(ask, round > answered.current ? 0 : 1_000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
    // `known` isn't here on purpose: learning the ID must not restart the round.
  }, [app, waiting, round, toolInput, openedAt]);

  const again = () => {
    setTrouble(null);
    setChecking(true);
    setRound((n) => n + 1);
  };
  const checkAgain = (
    <button type="button" className="sr-button" onClick={again} disabled={checking}>
      {checking ? "Checking…" : "Check again"}
    </button>
  );

  if (failed) return <p className="sr-error" role="alert">{failed}</p>;
  if (toolCancelled && !settled(report)) return <p className="sr-muted" role="status">This report was cancelled. Nothing was saved.</p>;

  const title = report ? titleOf(report) : "Sales report";
  if (report?.summary) {
    return (
      <Finished title={title} report={report} summary={report.summary}>
        {trouble ? <p className="sr-error" role="alert">{trouble}</p> : null}
        {report.awaiting_approval ? checkAgain : null}
      </Finished>
    );
  }
  if (report?.finished) {
    return (
      <section>
        <h1 className="sr-caption">{title}</h1>
        <p className={report.outcome === "cancelled" ? "sr-muted" : "sr-error"} role="alert">
          {report.error ?? "This report ended without being saved."}
        </p>
      </section>
    );
  }

  const progress = report?.progress ?? null;
  const percent = progress?.percent ?? null;
  return (
    <section>
      <h1 className="sr-caption">{title}</h1>
      {report?.awaiting_confirmation ? (
        // The question itself is the client's own form (elicitation), not this card.
        <p role="status">This report covers more than a year. Confirm its size in the form in this chat to continue.</p>
      ) : (
        <>
          <div
            className="sr-progress"
            role="progressbar"
            aria-label={`${title}: progress`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? undefined}
          >
            <div className="sr-progress-fill" style={{ width: `${percent ?? 0}%` }} />
          </div>
          <p className="sr-progress-text" role="status">
            <span>{progress?.message ?? "Starting"}</span>
            <span className="sr-muted">{percent === null ? "" : `${percent}%`}</span>
          </p>
        </>
      )}
      {trouble ? (
        <div className="sr-footer">
          <span className="sr-muted">{trouble}</span>
          {checkAgain}
        </div>
      ) : null}
    </section>
  );
}

function titleOf(r: ReportStatus): string {
  return `Sales report, ${r.to_year && r.to_year !== r.year ? `${r.year} to ${r.to_year}` : r.year}`;
}

// "2026-08" -> "Aug", when the title already says the year.
const shortMonth = (period: string) => monthLabel(period).split(" ")[0]!;

function approvalText(r: ReportStatus, s: Summary): string {
  if (s.published_at) return `Approved and published on ${formatDate(s.published_at)}.`;
  if (r.awaiting_approval) return "Ready. Waiting for a company admin to approve it.";
  return r.error ?? "Saved, but not published.";
}

function Finished({ title, report, summary: s, children }: { title: string; report: ReportStatus; summary: Summary; children: React.ReactNode }) {
  const currency = currencyOf(s);
  const byYear = s.trend.length > 0 && !s.trend[0]!.period.includes("-");
  const oneYear = !report.to_year || report.to_year === report.year;
  const best = s.best_month ? ` Best month: ${monthLabel(s.best_month)}.` : "";
  return (
    <section>
      <h1 className="sr-caption">{title}</h1>
      <dl className="sr-totals">
        <Figure name="Revenue" value={formatMoney(s.revenue, currency)} />
        <Figure name="Orders" value={s.orders.toLocaleString("en-PK")} />
        <Figure name="Units" value={s.units.toLocaleString("en-PK")} />
        {s.best_month ? <Figure name="Best month" value={monthLabel(s.best_month)} /> : null}
      </dl>
      {s.orders === 0 ? (
        <p className="sr-muted">There were no sales in this period.</p>
      ) : (
        <>
          <div role="img" aria-label={`Revenue by ${byYear ? "year" : "month"}, ${formatMoney(s.revenue, currency)} in total.${best}`}>
            <MonthColumns rows={s.trend.map((t) => ({ group: t.period, revenue: t.revenue }))} currency={currency} axisLabel={oneYear ? shortMonth : monthLabel} />
          </div>
          {/* The chart's numbers for screen readers. */}
          <table className="sr-visually-hidden">
            <caption>Revenue by {byYear ? "year" : "month"}</caption>
            <tbody>
              {s.trend.map((t) => (
                <tr key={t.period}>
                  <th scope="row">{monthLabel(t.period)}</th>
                  <td>{formatMoney(t.revenue, currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="sr-columns">
            <Ranking title="Top products" rows={s.top_products} currency={currency} />
            <Ranking title="Top customers" rows={s.top_customers} currency={currency} />
          </div>
        </>
      )}
      <div className="sr-footer">
        <span className="sr-muted" role="status">{approvalText(report, s)}</span>
        {children}
      </div>
    </section>
  );
}

function Figure({ name, value }: { name: string; value: string }) {
  return (
    <div>
      <dt>{name}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function Ranking({ title, rows, currency }: { title: string; rows: { name: string; revenue: number }[]; currency: string }) {
  return (
    <div className="sr-table-wrap">
      <table className="sr-table">
        <caption>{title}</caption>
        <thead className="sr-visually-hidden">
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Revenue</th>
          </tr>
        </thead>
        <tbody>
          {/* Two customers may share a name, so the rank is the key. */}
          {rows.map((r, i) => (
            <tr key={i}>
              <td className="sr-wrap">{r.name}</td>
              <td className="sr-num">{formatMoney(r.revenue, currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
