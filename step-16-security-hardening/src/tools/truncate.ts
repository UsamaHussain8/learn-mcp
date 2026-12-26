// Keeps a tool's text content short: it lands in the model's context.
export function truncateText(text: string, max = 4_000): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
