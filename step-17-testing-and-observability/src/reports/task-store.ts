import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { type CreateTaskParams, type DetailedTask, type Task, type TaskAccess, type TaskInputRequests, TasksExtension, type TaskStore } from "@modelcontextprotocol/server/ext/tasks";
import { z } from "zod";
import { forTenant } from "../db/for-tenant";
import { inSpan, whose } from "../spans";
import { tenantEnvelope, tenantObjectName } from "../tenant/names";
import type { Tenant } from "../tenant/tenant";
import { safeLogFields } from "../answers/errors";
import { CONFIRMATION_EVENT, CONFIRMATION_STEP, type ConfirmationEvent, ConfirmationEventSchema, yearsLabel } from "./params";
import { describeRun, type LoadedReport, loadReport, progressOf, reportResult } from "./status";
import { cancelRun, moveStep, type RunRecord } from "./store";

// Sales reports as MCP tasks (step 14). The SDK's TasksExtension answers
// tasks/get, tasks/update and tasks/cancel; this store tells it about OUR
// tasks. It keeps nothing of its own: a task IS a report run, and
//
//   task ID = report_id = the Workflow instance ID
//
// so any copy of this stateless Worker can answer for any task, from the
// run's records in Neon and the Workflow engine's status.
//
// WHOSE TASK IT IS
// A store is made per request, for that request's verified tenant, and every
// read goes through loadReport: the caller's company (row-level security) and
// the caller themselves (requested_by). A colleague's task, another
// company's and a made-up ID all get the same "Task not found".

/** How often a client should ask, in ms. A report takes seconds to a few minutes. */
const POLL_INTERVAL_MS = 5_000;

const LOST = "This report run can't be found any more and didn't finish. Start the report again.";

const CANCELLED_REASON = "Cancelled: the person who asked for this report cancelled it. Nothing was saved.";

// The one question a report may ask. A key names one question for the task's
// whole life, and a run asks this one at most once.
export const CONFIRM_KEY = "confirm_report_size";

/** The form for a report over more than a year: how big it is, and a yes or no. */
function confirmationForm(run: RunRecord): TaskInputRequests {
  const { size } = run;
  const covers = size
    ? size.orders === 0
      ? "There are no orders in that period."
      : `It would read ${size.orders} orders (${size.lines} order lines), from ${size.first_order} to ${size.last_order}.`
    : "";
  return {
    [CONFIRM_KEY]: {
      method: "elicitation/create",
      params: {
        mode: "form",
        message: `The ${yearsLabel(run.year, run.to_year)} sales report covers more than a year of orders. ${covers} Go ahead?`,
        requestedSchema: {
          type: "object",
          properties: { confirm: { type: "boolean", title: "Create this report", description: "Yes creates the report. No cancels it." } },
          required: ["confirm"],
        },
      },
    },
  };
}

// The person's answer. Declining or closing the form means no, and so does
// sending it with "confirm" off: only a clear yes goes ahead.
const Answer = z.discriminatedUnion("action", [
  z.object({ action: z.literal("accept"), content: z.object({ confirm: z.boolean() }) }),
  z.object({ action: z.enum(["decline", "cancel"]) }),
]);

/** The task for a run: which of the five task statuses it is in, and what goes with it. */
export function taskOf({ run, saved, engine }: LoadedReport): DetailedTask {
  const base = {
    taskId: run.report_id,
    createdAt: run.created_at,
    lastUpdatedAt: run.updated_at,
    // null: never discarded. The run's records stay in Neon.
    ttlMs: null,
    pollIntervalMs: POLL_INTERVAL_MS,
  };

  // Saved: the work the caller asked for is done, so the task is completed.
  // The run itself goes on, waiting up to 7 days for an admin's approval, but
  // that is someone else's decision, and the caller may see the numbers now.
  //
  // A finished task must never change, so its result describes the report as
  // it was when it was saved, whatever happens to it later (approved, refused,
  // expired). get_report_status has the approval's latest state.
  if (saved) {
    const asSaved = describeRun(
      { ...run, current_step: "wait for approval", outcome: null, outcome_reason: null },
      { ...saved, approved_by: null, published_at: null },
      { status: "waiting", error: null },
    );
    return {
      ...base,
      lastUpdatedAt: saved.saved_at,
      status: "completed",
      statusMessage: "The report is ready. It is waiting for a company admin's approval; get_report_status follows that.",
      result: reportResult(asSaved),
    };
  }

  // Ended without a report. Neon first: the engine forgets a run after 3 days.
  if (run.outcome) {
    const { error } = describeRun(run, null, engine);
    return { ...base, status: "cancelled", statusMessage: error ?? "The report was stopped before it was saved." };
  }
  if (engine.status === "terminated") return { ...base, status: "cancelled", statusMessage: "The report was stopped before it was saved." };

  // Crashed, or gone. "failed" is final, so it is only said when the engine
  // really said so: if it couldn't answer just now, the run is probably fine,
  // and the client should keep polling.
  if (engine.status === "errored" || engine.status === "complete" || engine.missing) {
    const message = engine.missing ? LOST : (engine.error ?? "The report failed. Start it again.");
    return { ...base, status: "failed", statusMessage: message, error: { code: ProtocolErrorCode.InternalError, message } };
  }

  // The run is asleep until the person answers (Workflow: waitForEvent).
  if (run.current_step === CONFIRMATION_STEP) {
    return { ...base, status: "input_required", statusMessage: "Waiting for you to confirm the size of this report.", inputRequests: confirmationForm(run) };
  }

  // Queued, running, paused, or waiting between a step's retries.
  return { ...base, status: "working", statusMessage: progressOf(run).message };
}

export class ReportTaskStore implements TaskStore {
  readonly #tenant: Tenant;
  constructor(tenant: Tenant) {
    this.#tenant = tenant;
  }

  // The tool has already recorded the run and started its Workflow, and
  // passes its ID as context. Reading it back here proves the rule that a
  // task exists before its handle is sent: tasks/get would find it now.
  async create(params: CreateTaskParams): Promise<Task> {
    const task = await this.#find(params.context?.reportId, params.principal);
    if (!task) throw new ProtocolError(ProtocolErrorCode.InternalError, "The report's task couldn't be created.");
    // A handle is a plain Task: no result or error, even if the run was that quick.
    const { taskId, status, statusMessage, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs } = task;
    return { taskId, status, statusMessage, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs };
  }

  get(taskId: string, access?: TaskAccess): Promise<DetailedTask | undefined> {
    return this.#find(taskId, access?.principal);
  }

  // The person's answer to the confirmation form. It is passed to the waiting
  // run as an event, stamped with the company and user of THIS request's
  // verified token. #load has already refused anyone who didn't start the
  // task, and resolveTenant anyone who has left the company; the run checks
  // both again when it wakes, because the event may outlive either.
  async update(taskId: string, responses: Record<string, unknown>, access?: TaskAccess): Promise<boolean> {
    const loaded = await this.#load(taskId, access?.principal);
    if (!loaded) return false;
    // MCP Tasks: ignore answers to questions that aren't open (never asked, or answered already).
    if (taskOf(loaded).status !== "input_required" || !Object.hasOwn(responses, CONFIRM_KEY)) return true;
    const answer = Answer.safeParse(responses[CONFIRM_KEY]);
    if (!answer.success) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `inputResponses["${CONFIRM_KEY}"] must be an elicitation result, and an accepted one needs content.confirm (true or false).`);
    }
    const payload: ConfirmationEvent = ConfirmationEventSchema.parse({
      tenant: tenantEnvelope(this.#tenant),
      confirmed: answer.data.action === "accept" && answer.data.content.confirm,
    });
    const { report_id } = loaded.run;
    try {
      await inSpan("workflow.send_event", { ...whose(this.#tenant), "stockroom.report_id": report_id, "stockroom.workflow_event": CONFIRMATION_EVENT }, async () =>
        (await env.SALES_REPORTS.get(report_id)).sendEvent({ type: CONFIRMATION_EVENT, payload }),
      );
    } catch (err) {
      this.#log("task_answer_failed", report_id, err);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The answer couldn't be delivered to the report just now. Try again in a moment.");
    }
    // Answered: stop asking right away, not only when the run has woken up. If
    // this write fails, the run's own next step does the same a moment later.
    try {
      await forTenant(this.#tenant, (db) => moveStep(db, this.#tenant.orgId, report_id, CONFIRMATION_STEP, "check confirmation"));
    } catch (err) {
      this.#log("task_answer_not_noted", report_id, err);
    }
    return true;
  }

  // Stops the run: first recorded in Neon, which decides between a cancel and
  // a save that happen together (cancelRun), then the Workflow instance is
  // terminated. Once the report is saved the task is completed and a cancel
  // changes nothing: the run stays, waiting for its approval.
  async cancel(taskId: string, access?: TaskAccess): Promise<boolean> {
    const loaded = await this.#load(taskId, access?.principal);
    if (!loaded) return false;
    const { report_id } = loaded.run;
    const { orgId, userId } = this.#tenant;
    // Already ended some other way (failed counts): nothing to stop, and a finished task never changes.
    const now = taskOf(loaded).status;
    if (now === "completed" || now === "failed") return true;
    let cancelled: boolean;
    try {
      cancelled = await forTenant(this.#tenant, (db) => cancelRun(db, orgId, userId, report_id, CANCELLED_REASON));
    } catch (err) {
      this.#log("task_cancel_failed", report_id, err);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The report couldn't be cancelled just now. Try again in a moment.");
    }
    if (!cancelled || ["complete", "errored", "terminated"].includes(loaded.engine.status)) return true;
    try {
      await inSpan("workflow.cancel", { ...whose(this.#tenant), "stockroom.report_id": report_id }, async () => (await env.SALES_REPORTS.get(report_id)).terminate());
    } catch (err) {
      // Still cancelled: the run's next step finds it so, and stops without
      // saving. Cancelling again tries the terminate again.
      this.#log("task_terminate_failed", report_id, err);
    }
    return true;
  }

  #log(event: string, taskId: string, err: unknown): void {
    console.error(JSON.stringify({ event, taskId, orgId: this.#tenant.orgId, requestId: this.#tenant.requestId, ...safeLogFields(err) }));
  }

  async #find(taskId: unknown, principal: string | undefined): Promise<DetailedTask | undefined> {
    const loaded = await this.#load(taskId, principal);
    return loaded ? taskOf(loaded) : undefined;
  }

  /** The run behind a task, only if it is this caller's. */
  async #load(taskId: unknown, principal: string | undefined): Promise<LoadedReport | undefined> {
    // Second lock on the same door: the extension's idea of the caller must be this store's tenant.
    if (principal !== tenantObjectName(this.#tenant)) return undefined;
    const id = z.uuid().safeParse(taskId);
    if (!id.success) return undefined;
    try {
      return (await loadReport(this.#tenant, id.data)) ?? undefined;
    } catch (err) {
      this.#log("task_read_failed", id.data, err);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The task can't be read just now. Try again in a moment.");
    }
  }
}

/** The Tasks extension for one request's server. */
export function reportTasks(tenant: Tenant): TasksExtension {
  return new TasksExtension(new ReportTaskStore(tenant), {
    defaultTtlMs: null,
    defaultPollIntervalMs: POLL_INTERVAL_MS,
    // Who a task belongs to: this person in this company. The SDK's default is
    // the client app's ID plus authInfo.extra.sub, which our tokens don't fill
    // in, so everyone using the same app would have counted as one person.
    principal: () => tenantObjectName(tenant),
  });
}
