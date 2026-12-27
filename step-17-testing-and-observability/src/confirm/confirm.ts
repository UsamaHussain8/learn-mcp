import { env } from "cloudflare:workers";
import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  type InputRequiredResult,
  inputResponse,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { DATA_NOTICE } from "../text";
import { userStateFor } from "../state/user-state-stub";
import type { Tenant } from "../tenant/tenant";
import { safeLogFields, toolError } from "../answers/errors";
import { bindingText, type Channel } from "./bind";
import type { Confirmation } from "./shapes";

// CONFIRMATIONS (step 16). A tool that can't be undone asks the PERSON first.
// Before, the model could say "confirmed: true" by itself, so text hidden in a
// file could talk it into deleting something.
//
// An app that can show forms (elicitation) gets this, in two requests:
//   1. The tool answers input_required: a form saying exactly what will happen,
//      with a word to type, and a sealed requestState. Nothing has been done.
//   2. The app sends the same call again with what the person typed and the
//      state. Only if the state is ours, unused, in time and for exactly this
//      call does the tool go ahead.
// The model never sees the form and can't fill it in.
//
// An app without forms gets a summary and a sealed confirmation_token, and must
// send the token back in a second call. That is WEAKER: it proves the summary
// was made for exactly these arguments, not that a person said yes. An app
// that can show forms is never offered it, and can't use one.
//
// Nothing is kept on the server between the two requests except the IDs of
// confirmations already used (UserState.useConfirmation).

/** How long a confirmation works: long enough to read it, short enough to be about now. */
export const CONFIRMATION_SECONDS = 5 * 60;

const KEY = "confirm"; // the form's name in inputRequests and inputResponses

export type Action = {
  tool: string;
  /** The call's own arguments, without confirmation_token. */
  args: Record<string, unknown>;
  /** What will happen, in full sentences, for the person to read. Built by the server from its own data. */
  summary: string;
  /** What the person must type. */
  word: string;
};

/** Sealed inside the state: signed, so it can't be changed, but readable. So: no names, no data. */
type Sealed = { id: string; shown: string };

export type Decision =
  /** The person said yes to exactly this. Do it now. */
  | { state: "confirmed" }
  /** The app has no forms: show this summary, do nothing. */
  | { state: "preview"; text: string; confirmation: Confirmation }
  /** Return this as it is: the form, or a refusal. Do nothing. */
  | { state: "stop"; result: InputRequiredResult | ReturnType<typeof toolError> };

const Capabilities = z.object({ elicitation: z.object({ form: z.unknown(), url: z.unknown() }).partial() });

/** Whether this request's app can show the user a form. "elicitation: {}" means it can. */
export function canShowForm(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const declared = Capabilities.safeParse(envelope?.[CLIENT_CAPABILITIES_META_KEY]);
  if (!declared.success) return false;
  const { form, url } = declared.data.elicitation;
  return form !== undefined || url === undefined;
}

// The SDK's codec seals with HMAC-SHA256, adds the expiry, and checks both the
// seal and our bind text in constant time. Made per call, so its bind function
// can hold this call's tool and arguments, which the SDK's context lacks.
function codecFor(tenant: Tenant, action: Action, channel: Channel) {
  return createRequestStateCodec<Sealed>({
    key: env.CONFIRMATION_KEY,
    ttlSeconds: CONFIRMATION_SECONDS,
    bind: () => bindingText({ tenant, tool: action.tool, args: action.args, channel }),
  });
}

async function fingerprint(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function refuse(tenant: Tenant, action: Action, reason: string, text: string): Decision {
  // No arguments and no state in the log: only that it happened, and why.
  console.warn(JSON.stringify({ event: "confirmation_refused", reason, tool: action.tool, orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId }));
  return { state: "stop", result: toolError(`Not confirmed, so nothing was done. ${text}`) };
}

// One answer for a state that isn't ours, was changed, or belongs to another
// person, company, app, tool or set of arguments. Which one it was goes to our
// log, not to whoever is trying.
const NOT_VALID = "This confirmation isn't valid for this call. Call the tool again without one, and let the user confirm what it shows.";

async function ask(ctx: ServerContext, tenant: Tenant, action: Action, note = ""): Promise<Decision> {
  const state = await codecFor(tenant, action, "form").mint({ id: crypto.randomUUID(), shown: await fingerprint(action.summary) }, ctx);
  return {
    state: "stop",
    result: inputRequired({
      inputRequests: {
        [KEY]: inputRequired.elicit({
          message: `${note}${action.summary}\n\nTo go ahead, type ${action.word}`,
          requestedSchema: {
            type: "object",
            properties: { typed: { type: "string", title: `Type ${action.word} to confirm`, minLength: 1, maxLength: 254 } },
            required: ["typed"],
          },
        }),
      },
      requestState: state,
    }),
  };
}

async function preview(ctx: ServerContext, tenant: Tenant, action: Action, note = ""): Promise<Decision> {
  const expiresAt = new Date(Date.now() + CONFIRMATION_SECONDS * 1000).toISOString();
  const token = await codecFor(tenant, action, "token").mint({ id: crypto.randomUUID(), shown: await fingerprint(action.summary) }, ctx);
  return {
    state: "preview",
    text:
      `NOT DONE YET. ${note}${action.summary}\n\n${DATA_NOTICE}\n\nShow this to the user and ask them to confirm. Only after they say yes, in a later ` +
      `message, call ${action.tool} again with the same arguments and confirmation_token: ${token}`,
    confirmation: { data_notice: DATA_NOTICE, summary: action.summary, confirmation_token: token, expires_at: expiresAt },
  };
}

/**
 * Asks the person to confirm, or checks that they just did. Call it after
 * every other check (rate limit, role, valid input) and right before the
 * action, and act only on "confirmed".
 */
export async function confirmAction(ctx: ServerContext, tenant: Tenant, action: Action, token: string | undefined): Promise<Decision> {
  try {
    return await decide(ctx, tenant, action, token);
  } catch (err) {
    // No key, a key that is too short, or the user's state out of reach: stop.
    console.error(JSON.stringify({ event: "confirmation_unavailable", tool: action.tool, ...safeLogFields(err) }));
    return { state: "stop", result: toolError("The confirmation couldn't be checked just now, so nothing was done. Try again in a moment.", "failed", "user_state") };
  }
}

async function decide(ctx: ServerContext, tenant: Tenant, action: Action, token: string | undefined): Promise<Decision> {
  const forms = canShowForm(ctx);
  // The raw text the app sent: we set no requestState hook on the server, because
  // the codec needs the tool and its arguments, which only we know here.
  const sentState = ctx.mcpReq.requestState<unknown>();
  const answers = ctx.mcpReq.inputResponses;

  let channel: Channel;
  let sealed: string;
  if (forms) {
    if (token !== undefined) return refuse(tenant, action, "token_from_app_with_forms", "This app can ask the user itself, so confirmation_token isn't accepted. Call again without it.");
    if (sentState === undefined && answers === undefined) return ask(ctx, tenant, action);
    if (typeof sentState !== "string") return refuse(tenant, action, "missing_state", NOT_VALID);
    channel = "form";
    sealed = sentState;
  } else {
    if (sentState !== undefined || answers !== undefined) return refuse(tenant, action, "form_answer_from_app_without_forms", NOT_VALID);
    if (token === undefined) return preview(ctx, tenant, action);
    channel = "token";
    sealed = token;
  }

  let confirmation: Sealed;
  try {
    confirmation = await codecFor(tenant, action, channel).verify(sealed, ctx);
  } catch (err) {
    // The codec's reasons: malformed, mac (changed), expired, bind (another
    // person, company, app, tool, channel or arguments).
    const reason = err instanceof Error ? err.message : "";
    if (!["malformed", "mac", "expired", "bind"].includes(reason)) throw err; // not a verdict on the state: a broken key
    if (reason === "expired") return refuse(tenant, action, reason, `It has expired: a confirmation works for ${CONFIRMATION_SECONDS / 60} minutes. Call the tool again for a new one.`);
    return refuse(tenant, action, reason, NOT_VALID);
  }

  if (channel === "form") {
    const answer = inputResponse(answers, KEY);
    if (answer.kind !== "elicit") return ask(ctx, tenant, action); // the state came back without an answer
    if (answer.action !== "accept") return refuse(tenant, action, answer.action, "The user said no or closed the form. Don't ask again unless they want to.");
    const typed = answer.content?.typed;
    if (typeof typed !== "string" || typed.trim().toLowerCase() !== action.word.toLowerCase()) {
      return refuse(tenant, action, "wrong_word", `The user didn't type ${action.word}. If they still want this, call the tool again.`);
    }
  }

  // What the person read must still be true: a price, a draft or a name may
  // have changed since. If so, they are asked again about how it is now.
  if (confirmation.shown !== (await fingerprint(action.summary))) {
    const note = "Something changed since you were asked, so please check again. ";
    return channel === "form" ? ask(ctx, tenant, action, note) : preview(ctx, tenant, action, note);
  }

  // Last, so only a complete yes uses it up. Sealing can't stop a second use.
  if (!(await userStateFor(tenant).useConfirmation(confirmation.id, CONFIRMATION_SECONDS))) {
    return refuse(tenant, action, "used", "This confirmation was already used. It may already be done: check before calling the tool again.");
  }
  return { state: "confirmed" };
}
