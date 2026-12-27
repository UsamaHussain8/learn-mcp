import type { WebhookSendOutcome, WebhookSendRequest } from "@modelcontextprotocol/server/ext/events";
import { env } from "cloudflare:workers";
import { checkWebhookUrl, type Resolver } from "./webhook-url";

/** A receiver has this long to answer, the address check included. Past it, we hang up and retry later. */
export const SEND_TIMEOUT_MS = 10_000;
// A receiver only has to echo a short challenge. Anything longer is cut off.
const MAX_REPLY_BYTES = 4096;

async function readSome(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  while (size < MAX_REPLY_BYTES) {
    const { done, value } = await reader.read();
    if (done) return text;
    size += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  return text;
}

/** What happened to one POST. blocked: the address isn't allowed, so nothing was sent and a retry is pointless. */
export type Sent = { outcome: WebhookSendOutcome; blocked?: string };

/**
 * The only place this server POSTs to an address a client gave. It checks the
 * address first, every time (webhook-url.ts), never follows a redirect, and
 * gives up after SEND_TIMEOUT_MS. The SDK has already signed the headers.
 */
export async function sendWebhook(request: WebhookSendRequest, resolve?: Resolver): Promise<Sent> {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(SEND_TIMEOUT_MS)]);
  const check = await checkWebhookUrl(request.url, { resolve, ownHost: new URL(env.BETTER_AUTH_URL).hostname, signal });
  if (!check.ok) {
    // The SDK knows only a few kinds of failure, and the subscriber learns no
    // more than this: never what we saw at an address they shouldn't reach.
    return { outcome: { error: "connection_refused" }, ...(check.kind === "blocked" && { blocked: check.reason }) };
  }
  try {
    const response = await fetch(request.url, {
      method: "POST",
      headers: request.headers,
      body: request.body,
      // A redirect could lead to an address we never checked, so a 3xx comes
      // back as it is and counts as a failed delivery.
      redirect: "manual",
      signal,
    });
    return { outcome: { status: response.status, body: await readSome(response) } };
  } catch {
    return { outcome: { error: signal.aborted ? "timeout" : "connection_refused" } };
  }
}
