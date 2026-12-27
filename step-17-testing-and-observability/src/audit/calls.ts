import { ProtocolError, type ServerExtension } from "@modelcontextprotocol/server";
import { EventsError } from "@modelcontextprotocol/server/ext/events";
import { waitUntil } from "cloudflare:workers";
import { WRITE_METHODS } from "../auth/scopes";
import { hideSecrets, safeLogFields, safeText } from "../safe-log";
import type { Tenant } from "../tenant/tenant";
import { inSpan, whose } from "../spans";
import { ERROR_KEY, type ErrorType, RESULT_KEY } from "../answers/errors";
import { audit, type AuditResult } from "./audit";

// The one place every tool call passes on its way in and out, so no tool can
// forget its audit record. It wraps the SDK's own handler, which means calls
// refused before the tool runs (an unknown tool, a wrong argument) are
// recorded too. A call without the right scope never gets this far: that
// refusal is recorded in src/tools/scopes.ts.

/** Records one call in the background, so the user doesn't wait for it. */
export function auditCall(tenant: Tenant, action: string, result: AuditResult, durationMs?: number): void {
  waitUntil(audit(tenant.database, { orgId: tenant.orgId, actor: tenant.userId, app: tenant.clientId, action, result, requestId: tenant.requestId, durationMs }));
}

/**
 * The log line for one tool call (step 17), for finding what broke and how slow
 * it was. The audit record above is the security log; this is the operations
 * log. Never the arguments, the answer, a name or an email: IDs and fixed words
 * only. "failed" is written at error level, so Cloudflare's error filters find
 * the calls where something of ours broke and not the ones a rule refused.
 */
export function logToolCall(tenant: Tenant, tool: string, result: AuditResult, errorType: ErrorType | null, durationMs: number): void {
  const line = JSON.stringify({
    event: "tool_call", tool, userId: tenant.userId, orgId: tenant.orgId, app: tenant.clientId, requestId: tenant.requestId, durationMs, result, errorType,
  });
  if (result === "failed") console.error(line);
  else console.log(line);
}

type Answer = {
  isError?: boolean;
  resultType?: string;
  content?: { type: string; text?: string }[];
  structuredContent?: { confirmation?: unknown };
  _meta?: Record<string, unknown>;
};

// How a call ended, and the answer to send.
function read(tool: string, tenant: Tenant, answer: Answer): { result: AuditResult; errorType: ErrorType | null; answer: Answer } {
  if (!answer.isError) {
    const asked = answer.resultType === "input_required" || Boolean(answer.structuredContent?.confirmation);
    return { result: asked ? "asked" : "ok", errorType: null, answer };
  }
  const { [RESULT_KEY]: said, [ERROR_KEY]: errorType, ...meta } = answer._meta ?? {};
  if (said) {
    const { _meta, ...rest } = answer;
    return { result: said as AuditResult, errorType: errorType as ErrorType, answer: Object.keys(meta).length ? { ...rest, _meta: meta } : rest };
  }
  const text = answer.content?.[0]?.text ?? "";
  // The SDK's own answer to wrong arguments. It may repeat what was sent.
  if (text.startsWith("Input validation error")) {
    return { result: "refused", errorType: "invalid_arguments", answer: { ...answer, content: [{ type: "text", text: hideSecrets(text) }] } };
  }
  // Not one of our sentences: the tool threw, and the SDK put the raw error in
  // the answer. That text can hold anything, so it goes to our log, made safe,
  // and the app gets a plain one.
  console.error(JSON.stringify({ event: "tool_threw", tool, orgId: tenant.orgId, requestId: tenant.requestId, error: safeText(text) }));
  return {
    result: "failed",
    errorType: "unexpected",
    answer: { isError: true, content: [{ type: "text", text: `Something went wrong in ${tool}, and it may not have finished. Check before trying again.` }] },
  };
}

export function auditExtension(tenant: Tenant): ServerExtension {
  return {
    id: "io.stockroom/audit",
    setup(ctx) {
      ctx.use("tools/call", (request, requestCtx, next) =>
        // The span every database, queue and workflow span of this call sits under.
        inSpan("tool.call", { ...whose(tenant), "stockroom.user_id": tenant.userId }, async (add) => {
          const started = Date.now();
          const asked = String(request.params?.name);
          const record = (tool: string, result: AuditResult, errorType: ErrorType | null) => {
            const durationMs = Date.now() - started;
            auditCall(tenant, tool, result, durationMs);
            logToolCall(tenant, tool, result, errorType, durationMs);
            add({ "stockroom.tool": tool, "stockroom.result": result, "error.type": errorType ?? undefined });
          };
          try {
            const done = read(asked, tenant, (await next(request, requestCtx)) as Answer);
            record(asked, done.result, done.errorType);
            return done.answer as Awaited<ReturnType<typeof next>>;
          } catch (err) {
            // A protocol error: no such tool, mostly. The name is then whatever
            // the caller typed, so it is not written down.
            const known = err instanceof ProtocolError;
            record("unknown_tool", known ? "refused" : "failed", known ? "unknown_tool" : "unexpected");
            if (!known) console.error(JSON.stringify({ event: "tool_call_failed", requestId: tenant.requestId, ...safeLogFields(err) }));
            throw err;
          }
        }),
      );
      // The changes that aren't tools: answering or cancelling a task, and
      // starting or ending an event subscription. They fail by throwing.
      for (const method of WRITE_METHODS) {
        ctx.use(method, async (request, requestCtx, next) => {
          const started = Date.now();
          try {
            const answer = await next(request, requestCtx);
            auditCall(tenant, method, "ok", Date.now() - started);
            return answer;
          } catch (err) {
            const denied = err instanceof EventsError && err.kind === "forbidden";
            auditCall(tenant, method, denied ? "denied" : err instanceof ProtocolError ? "refused" : "failed", Date.now() - started);
            throw err;
          }
        });
      }
    },
  };
}
