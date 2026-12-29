// Formatting helpers shared by every widget. Stockroom's customers are in
// Pakistan, so numbers and dates use Pakistani conventions and Pakistan time.
// The currency is the company's own (its settings), which each sales tool
// returns in its result's `currency` field; it is a label only, nothing is
// converted. PKR is only the fallback for a result without the field.

export const FALLBACK_CURRENCY = "PKR";

// A 3-letter code from a tool result, or the fallback if it is missing or odd.
export function currencyOf(value: unknown): string {
  const code = (value as { currency?: unknown } | null | undefined)?.currency;
  return typeof code === "string" && /^[A-Z]{3}$/.test(code) ? code : FALLBACK_CURRENCY;
}

// One formatter per currency, made on first use.
const formatters = new Map<string, Intl.NumberFormat>();
function moneyFormat(currency: string): Intl.NumberFormat {
  let f = formatters.get(currency);
  if (!f) {
    f = new Intl.NumberFormat("en-PK", { style: "currency", currency, maximumFractionDigits: 0 });
    formatters.set(currency, f);
  }
  return f;
}

/** 125000 in the given currency, in whole units, such as "Rs 125,000" for PKR (the database stores exact amounts). */
export function formatMoney(amount: number | string, currency: string = FALLBACK_CURRENCY): string {
  const value = typeof amount === "string" ? Number(amount) : amount;
  if (!Number.isFinite(value)) return String(amount);
  try {
    return moneyFormat(currency).format(value);
  } catch {
    // An unknown code: show the plain number with the code rather than fail.
    return `${currency} ${value}`;
  }
}

/** The label beside a ranked bar: the whole amount, never "169K", because it answers "how much each?" and a phone can't hover for more. */
export function barLabel(revenue: number, sharePct: number, currency: string): string {
  return `${formatMoney(revenue, currency)} · ${sharePct}%`;
}

const day = new Intl.DateTimeFormat("en-PK", {
  year: "numeric",
  month: "short",
  day: "numeric",
  timeZone: "Asia/Karachi",
});

/** An ISO date or timestamp -> "10 Dec 2026". Leaves anything unparseable as it was. */
export function formatDate(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : day.format(date);
}
