// Formatting helpers shared by every widget. Stockroom's customers are in
// Pakistan, so money is Pakistani rupees and dates are shown in Pakistan time.

const pkr = new Intl.NumberFormat("en-PK", {
  style: "currency",
  currency: "PKR",
  maximumFractionDigits: 0,
});

/** 125000 -> "Rs 125,000" (whole rupees; the database stores exact amounts). */
export function formatPkr(amount: number | string): string {
  const value = typeof amount === "string" ? Number(amount) : amount;
  return Number.isFinite(value) ? pkr.format(value) : String(amount);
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
