import { ProtocolError, type ServerExtension } from "@modelcontextprotocol/server";
import { EventsError } from "@modelcontextprotocol/server/ext/events";
import { waitUntil } from "cloudflare:workers";
import { WRITE_METHODS } from "../auth/scopes";
import { hideSecrets, safeLogFields, safeText } from "../safe-log";
import type { Tenant } from "../tenant/tenant";
import { RESULT_KEY } from "../tools/errors";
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

type Answer = {
  isError?: boolean;
  resultType?: string;
  content?: { type: string; text?: string }[];
  structuredContent?: { confirmation?: unknown };
  _meta?: Record<string, unknown>;
};

// How a call ended, and the answer to send.
function read(tool: string, tenant: Tenant, answer: Answer): { result: AuditResult; answer: Answer } {
  if (!answer.isError) {
    const asked = answer.resultType === "input_required" || Boolean(answer.structuredContent?.confirmation);
    return { result: asked ? "asked" : "ok", answer };
  }
  const { [RESULT_KEY]: said, ...meta } = answer._meta ?? {};
  if (said) {
    const { _meta, ...rest } = answer;
    return { result: said as AuditResult, answer: Object.keys(meta).length ? { ...rest, _meta: meta } : rest };
  }
  const text = answer.content?.[0]?.text ?? "";
  // The SDK's own answer to wrong arguments. It may repeat what was sent.
  if (text.startsWith("Input validation error")) {
    return { result: "refused", answer: { ...answer, content: [{ type: "text", text: hideSecrets(text) }] } };
  }
  // Not one of our sentences: the tool threw, and the SDK put the raw error in
  // the answer. That text can hold anything, so it goes to our log, made safe,
  // and the app gets a plain one.
  console.error(JSON.stringify({ event: "tool_threw", tool, orgId: tenant.orgId, requestId: tenant.requestId, error: safeText(text) }));
  return {
    result: "failed",
    answer: { isError: true, content: [{ type: "text", text: `Something went wrong in ${tool}, and it may not have finished. Check before trying again.` }] },
  };
}

export function auditExtension(tenant: Tenant): ServerExtension {
  return {
    id: "io.stockroom/audit",
    setup(ctx) {
      ctx.use("tools/call", async (request, requestCtx, next) => {
        const started = Date.now();
        const asked = String(request.params?.name);
        try {
          const done = read(asked, tenant, (await next(request, requestCtx)) as Answer);
          auditCall(tenant, asked, done.result, Date.now() - started);
          return done.answer as Awaited<ReturnType<typeof next>>;
        } catch (err) {
          // A protocol error: no such tool, mostly. The name is then whatever
          // the caller typed, so it is not written down.
          auditCall(tenant, "unknown_tool", err instanceof ProtocolError ? "refused" : "failed", Date.now() - started);
          if (!(err instanceof ProtocolError)) console.error(JSON.stringify({ event: "tool_call_failed", requestId: tenant.requestId, ...safeLogFields(err) }));
          throw err;
        }
      });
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
