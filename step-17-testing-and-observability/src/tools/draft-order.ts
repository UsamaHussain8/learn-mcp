import type { McpServer } from "@modelcontextprotocol/server";
import { waitUntil } from "cloudflare:workers";
import { dataResult, noted, withNotice } from "../answers/untrusted";
import { plain } from "../text";
import { confirmAction } from "../confirm/confirm";
import { HOW_TO_CONFIRM } from "../confirm/shapes";
import { forTenant } from "../db/for-tenant";
import { requestPublish } from "../events/messages";
import { recordOrderEvents } from "../events/outbox";
import { type CreatedOrder, createOrder, findCustomer, findProducts, OrderInputError } from "../sales/create-order";
import {
  AddToDraftInput,
  ClearDraftInput,
  ClearDraftOutput,
  DraftOutput,
  EmptyInput,
  SubmitDraftInput,
  SubmitDraftOutput,
} from "../sales/draft-shapes";
import { CreateOrderInput, todayUtc } from "../sales/shapes";
import { type Currency, currencyFor } from "../settings/settings";
import type { Draft, DraftChange } from "../state/user-state";
import { userStateFor } from "../state/user-state-stub";
import { tenantEnvelope } from "../tenant/names";
import type { Tenant } from "../tenant/tenant";
import { createdText, orderSummary, PRICE_CHANGED } from "./create-order";
import { databaseError, safeLogFields, toolError } from "../answers/errors";
import { checkWriteLimit } from "../state/rate-limit";
import { needsRead, needsWrite } from "./scopes";

// The draft order tools (step 11): an order built over several messages
// ("add two desks for Data Darbar", "and three lamps", "make it for
// yesterday"), kept in the signed-in user's own UserState Durable Object
// between calls, then saved to Neon in one go by submit_draft.
//
// None of them takes a company or user: the object is chosen by
// userStateFor(tenant), from the verified token. The draft holds names and
// quantities only. Prices are read from the catalog when the order is saved,
// by the same createOrder code as create_order, so a draft can never set one.

function stateError(tool: string, err: unknown) {
  // The Durable Object couldn't be reached (a rare platform error). Nothing
  // about the draft goes to the logs, only what failed.
  console.error(JSON.stringify({ event: "user_state_error", tool, ...safeLogFields(err) }));
  return toolError(`Your draft couldn't be reached just now. Try ${tool} again in a moment.`, "failed", "user_state");
}

function draftView(d: Draft) {
  return {
    customer: d.customer,
    order_date: d.order_date,
    lines: d.lines,
    units: d.lines.reduce((s, l) => s + l.quantity, 0),
    draft_version: d.version,
    updated_at: d.updated_at,
  };
}

function draftText(d: Draft, heading: string): string {
  if (!d.customer && d.lines.length === 0) return `${heading} The draft is empty.`;
  const lines = d.lines.length ? d.lines.map((l) => `- ${l.quantity} x ${plain(l.product)}`).join("\n") : "- (no products yet)";
  return (
    `${heading} Draft order for ${d.customer ? plain(d.customer) : "(no customer yet)"}, dated ${d.order_date ?? "the day it's submitted"}:\n${lines}\n` +
    "Nothing is saved as an order until submit_draft is confirmed."
  );
}

export function registerDraftOrderTools(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Call this as soon as the user gives the first item of an order, even if more are coming. " +
        "Build an order step by step, over several messages, before saving it: set the customer, add products and " +
        "quantities, or set the order date. Each call ADDS to the user's one draft, which is kept between messages " +
        "and conversations; a product already in the draft gets the new quantity added on. Customers and products " +
        "must already exist in the user's company. To start over or lower a quantity, call clear_draft and add again. " +
        "Nothing becomes an order until submit_draft is confirmed. A draft left unchanged for 24 hours is thrown away. " +
        "For a complete order in one message, use create_order. The answer shows the whole draft, with anything left in it " +
        "from before, so there is no need to call view_draft first.",
      inputSchema: AddToDraftInput,
      outputSchema: withNotice(DraftOutput),
      scopeChallenge: needsWrite,
      // Not read-only: it changes the draft. Not destructive: it only adds
      // lines and quantities (or sets the customer and date of an unsaved
      // draft) and never removes anything. Not idempotent: the same call twice
      // adds the quantities twice. Closed world: only this user's own draft.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, lines, order_date }) => {
      // The write rate limit comes first (src/state/rate-limit.ts), so a
      // refused call changes nothing.
      const limited = await checkWriteLimit(tenant, "add_to_draft");
      if (limited) return limited;
      // Check the customer and products against the company's own data first,
      // and keep their real names, so the draft only ever holds things that
      // exist in this company. This is a read: the transaction is rolled back.
      const change: DraftChange = { order_date };
      try {
        await forTenant(
          tenant,
          async (db) => {
            if (customer) change.customer = { lookup: customer, name: (await findCustomer(db, tenant.orgId, customer)).name };
            if (lines?.length) {
              const found = await findProducts(db, tenant.orgId, lines.map((l) => l.product));
              change.lines = lines.map((l) => ({ product: found.get(l.product.toLowerCase())!.name, quantity: l.quantity }));
            }
          },
          "rollback",
        );
      } catch (err) {
        if (err instanceof OrderInputError) return toolError(`${err.message} The draft was not changed.`);
        return databaseError("add_to_draft", err);
      }

      try {
        const result = await userStateFor(tenant).addToDraft(change);
        if (!result.ok) return toolError(result.message);
        return dataResult(draftText(result.draft, "Added."), draftView(result.draft));
      } catch (err) {
        return stateError("add_to_draft", err);
      }
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View the draft order",
      description:
        "Show the user's draft order as it is now: customer, date, products and quantities. Use it when the user asks " +
        "what's in their order so far, or before submit_draft. It shows no prices: submit_draft's preview does. A draft " +
        "left unchanged for 24 hours is thrown away, so an empty draft may mean an old one expired.",
      inputSchema: EmptyInput,
      outputSchema: withNotice(DraftOutput),
      scopeChallenge: needsRead,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const draft = await userStateFor(tenant).viewDraft();
        return dataResult(draftText(draft, "Current draft."), draftView(draft));
      } catch (err) {
        return stateError("view_draft", err);
      }
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      description:
        "Throw away the user's draft order: customer, date and every line. Only the unsaved draft: orders already " +
        "saved are never touched. Use it when the user wants to start over or cancel the draft. " +
        HOW_TO_CONFIRM,
      inputSchema: ClearDraftInput,
      outputSchema: ClearDraftOutput,
      scopeChallenge: needsWrite,
      // Destructive: the draft's contents are gone for good. Idempotent:
      // clearing an empty draft again changes nothing.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmation_token }, ctx) => {
      // The write rate limit comes first (src/state/rate-limit.ts), so a
      // refused call changes nothing.
      const limited = await checkWriteLimit(tenant, "clear_draft");
      if (limited) return limited;
      try {
        const state = userStateFor(tenant);
        const draft = await state.viewDraft();
        // An empty draft has nothing to lose, so there is nothing to ask.
        if (draft.updated_at !== null) {
          const lines = draft.lines.map((l) => `- ${l.quantity} x ${plain(l.product)}`).join("\n") || "- (no products yet)";
          const summary = `Throw away your draft order for ${draft.customer ? plain(draft.customer) : "(no customer yet)"}:\n${lines}\nIt can't be brought back. Saved orders are not touched.`;
          const decision = await confirmAction(ctx, tenant, { tool: "clear_draft", args: {}, summary, word: "CLEAR" }, confirmation_token);
          if (decision.state === "stop") return decision.result;
          if (decision.state === "preview") return { content: [{ type: "text", text: decision.text }], structuredContent: { confirmation: decision.confirmation } };
        }
        // Only the draft they saw: a line added this moment is kept.
        const { cleared, version } = await state.clearDraft(draft.version);
        if (!cleared) return toolError("The draft changed at this very moment, so it was kept. Check it with view_draft.");
        return {
          content: [{ type: "text", text: "The draft is cleared. Saved orders are unchanged." }],
          structuredContent: { cleared: true as const, draft_version: version },
        };
      } catch (err) {
        return stateError("clear_draft", err);
      }
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft order",
      description:
        "Turn the user's draft into a saved order. " +
        HOW_TO_CONFIRM +
        " The order is saved with all its lines together, and only then is the draft emptied. If the draft or a price " +
        "changed meanwhile, nothing is saved and the user is asked again.",
      inputSchema: SubmitDraftInput,
      outputSchema: withNotice(SubmitDraftOutput),
      scopeChallenge: needsWrite,
      // Not read-only: it saves an order (when confirmed). Not destructive: it
      // adds an order and never changes or removes one; the draft it empties
      // has just become that order. Not idempotent: but a repeat can't make a
      // second order, because the draft is empty or its version has changed.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ confirmation_token }, ctx) => {
      // The write rate limit comes first (src/state/rate-limit.ts), so a
      // refused call changes nothing.
      const limited = await checkWriteLimit(tenant, "submit_draft");
      if (limited) return limited;
      const state = userStateFor(tenant);
      let draft: Draft;
      try {
        draft = await state.viewDraft();
      } catch (err) {
        return stateError("submit_draft", err);
      }

      if (draft.lines.length === 0) return toolError("The draft has no products yet. Add some with add_to_draft first.");
      if (!draft.customer_lookup) return toolError("The draft has no customer yet. Set one with add_to_draft first.");

      // The same checks as create_order (line count, each product once, the
      // date's range), so a draft can't save anything create_order wouldn't.
      const checked = CreateOrderInput.safeParse({
        customer: draft.customer_lookup,
        lines: draft.lines,
        order_date: draft.order_date ?? undefined,
      });
      if (!checked.success) {
        return toolError(`The draft can't be submitted: ${checked.error.issues.map((i) => i.message).join(" ")} Fix it with clear_draft and add_to_draft.`);
      }

      let order: CreatedOrder;
      let currency: Currency;
      try {
        // A preview runs the very same code and rolls it back, as create_order does.
        currency = await currencyFor(tenant);
        const run = (outcome: "commit" | "rollback", expected?: string) =>
          forTenant(
            tenant,
            async (db) => {
              const created = await createOrder(db, tenant.orgId, {
                customer: checked.data.customer,
                lines: checked.data.lines,
                orderDate: checked.data.order_date ?? todayUtc(),
              });
              if (expected !== undefined && orderSummary(created, currency) !== expected) throw new OrderInputError(PRICE_CHANGED);
              // Its events, in the same transaction, as in create_order.
              await recordOrderEvents(db, tenantEnvelope(tenant), created, { announceOrder: true });
              return created;
            },
            outcome,
          );
        const priced = await run("rollback");
        const summary = orderSummary(priced, currency);
        const decision = await confirmAction(ctx, tenant, { tool: "submit_draft", args: {}, summary, word: "SAVE" }, confirmation_token);
        if (decision.state === "stop") return decision.result;
        if (decision.state === "preview") {
          return {
            content: [{ type: "text", text: decision.text }],
            structuredContent: noted({ status: "preview" as const, currency, ...priced, order_id: null, draft_version: draft.version, draft_cleared: false, confirmation: decision.confirmation }),
          };
        }
        order = await run("commit", summary);
      } catch (err) {
        // Nothing was saved, and the draft is kept as it was, so the user can fix it.
        if (err instanceof OrderInputError) return toolError(`${err.message} Your draft is kept: fix it with clear_draft and add_to_draft.`);
        return databaseError("submit_draft", err);
      }

      // The order is committed in Neon. Only now empty the draft, and only if
      // it is still exactly the draft that was saved.
      let draftCleared = false;
      let note = "";
      waitUntil(requestPublish(tenantEnvelope(tenant)));
      try {
        draftCleared = (await state.clearDraft(draft.version)).cleared;
        if (!draftCleared) note = "\nThe draft changed while the order was being saved, so it was kept: check it with view_draft.";
      } catch (err) {
        console.error(JSON.stringify({ tool: "submit_draft", step: "clear draft after save", ...safeLogFields(err) }));
        note = "\nThe order is saved, but the draft couldn't be emptied. Call clear_draft before adding a new order.";
      }

      const structured = {
        status: "created" as const,
        currency,
        ...order,
        draft_version: draft.version,
        draft_cleared: draftCleared,
      };
      return dataResult(createdText(order, currency) + note, structured);
    },
  );
}
