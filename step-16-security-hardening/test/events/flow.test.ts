import { beforeAll, describe, expect, it } from "vitest";
import type { EventPayload } from "../../src/events/definitions";
import { WIDGET_URIS } from "../../src/widgets/resources";
import { callConfirmed, callTool, modernRpc, type ToolResult } from "../mcp";
import { company, DARBAR, DESK, type Person, saveOrder, setTarget } from "./helpers";

// The example flow in NOTES.md, end to end through /mcp: an order reaches the
// month's target, the event arrives, a widget shows the month, and a report
// task is made. The test plays the model's part: every tool argument comes
// from an event's payload, the way the event's description says.

const TASKS = { extensions: { "io.modelcontextprotocol/tasks": {} } };
type Poll = { events: { eventId: string; data: Record<string, unknown> }[]; cursor: string };
type Task = { resultType: string; taskId: string; status: string; result?: ToolResult };
type Tools = { tools: { name: string; annotations?: { readOnlyHint?: boolean }; _meta?: { ui?: { resourceUri?: string } } }[] };

let a: Person;
let tools: Tools["tools"];
const poll = async (name: string, cursor: string | null) => (await modernRpc<Poll>("events/poll", { name, arguments: {}, cursor }, a.accessToken)).result!;
const lastDay = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10);

beforeAll(async () => {
  a = await company("Flow company");
  tools = (await modernRpc<Tools>("tools/list", {}, a.accessToken)).result!.tools;
});

describe("the example flow", () => {
  it("goes from an order, to both events, to two widgets, to a finished report task", async () => {
    const { total: price } = await saveOrder(a, { outcome: "rollback" });
    await setTarget(a.orgId, price * 3);
    const from = { order: (await poll("order.created", null)).cursor, target: (await poll("sales.threshold_reached", null)).cursor };

    // An order of exactly the target, in a month with no other sales.
    const order = { customer: DARBAR, lines: [{ product: DESK, quantity: 3 }], order_date: "2001-02-10" };
    expect((await callConfirmed("create_order", order, 1, a.accessToken)).result.isError).toBeFalsy();

    // order.created -> list_orders -> the orders table, with that one order.
    const created = (await poll("order.created", from.order)).events[0]!.data as EventPayload<"order.created">;
    const table = await callTool("list_orders", { customer: created.customer, from: created.order_date, to: created.order_date }, 2, a.accessToken);
    expect((table.result.structuredContent!.orders as { order_id: number }[]).map((o) => o.order_id)).toEqual([created.order_id]);

    // sales.threshold_reached -> get_sales_summary -> the sales chart, adding up to the event's total.
    const reached = (await poll("sales.threshold_reached", from.target)).events[0]!.data as EventPayload<"sales.threshold_reached">;
    const chart = await callTool("get_sales_summary", { group_by: "product", from: `${reached.month}-01`, to: lastDay(reached.month) }, 3, a.accessToken);
    expect((chart.result.structuredContent!.totals as { revenue: number }).revenue).toBe(reached.total);

    // The user says yes -> generate_sales_report for the event's year -> a task, followed to its end.
    const year = Number(reached.month.slice(0, 4));
    const started = await modernRpc<Task>("tools/call", { name: "generate_sales_report", arguments: { year } }, a.accessToken, TASKS);
    expect(started.result).toMatchObject({ resultType: "task", status: "working" });
    let task = started.result!;
    for (let i = 0; i < 80 && task.status === "working"; i++) {
      await new Promise((r) => setTimeout(r, 750));
      task = (await modernRpc<Task>("tasks/get", { taskId: task.taskId }, a.accessToken, TASKS)).result!;
    }
    expect(task.status).toBe("completed");
    expect(task.result!.structuredContent!.summary).toMatchObject({ orders: 1, revenue: reached.total });
    // Some 30 calls in a row, each to a database in another region: about two minutes.
  }, 240_000);

  it("names, in each event's description, a read-only tool with a widget, and leaves the report to the user", async () => {
    const list = await modernRpc<{ events: { name: string; description: string }[] }>("events/list", {}, a.accessToken);
    const about = Object.fromEntries(list.result!.events.map((e) => [e.name, e.description]));
    for (const [event, tool, widget] of [
      ["order.created", "list_orders", WIDGET_URIS.ordersTable],
      ["sales.threshold_reached", "get_sales_summary", WIDGET_URIS.salesChart],
    ] as const) {
      expect(about[event]).toContain(tool);
      expect(tools.find((t) => t.name === tool)).toMatchObject({ annotations: { readOnlyHint: true }, _meta: { ui: { resourceUri: widget } } });
    }
    expect(about["sales.threshold_reached"]).toMatch(/generate_sales_report .*only if the user says yes/);
    expect(tools.find((t) => t.name === "generate_sales_report")).toMatchObject({ annotations: { readOnlyHint: false }, _meta: { ui: { resourceUri: WIDGET_URIS.taskStatus } } });
  });
});
