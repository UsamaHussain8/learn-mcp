import { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { describe, expect, it } from "vitest";
import { EVENTS, OrderCreatedPayload, SalesThresholdReachedPayload } from "../../src/events/definitions";

// What each event may and may not carry (step 15). Pure schemas: no database.

const order = { order_id: 1042, order_date: "2026-12-25", customer: "Data Darbar", total: 185000, currency: "PKR" };
const threshold = { month: "2026-12", total: 5_120_000, threshold: 5_000_000, currency: "PKR" };

describe("order.created", () => {
  it("accepts the documented payload", () => {
    expect(OrderCreatedPayload.parse(order)).toEqual(order);
  });

  it.each(["email", "phone", "address", "lines", "org_id", "user_id"])("refuses an extra field: %s", (field) => {
    expect(OrderCreatedPayload.safeParse({ ...order, [field]: "x" }).success).toBe(false);
  });

  it.each([
    ["no order number", { order_id: undefined }],
    ["a date that isn't one", { order_date: "25/12/2026" }],
    ["a currency we don't support", { currency: "XXX" }],
  ])("refuses %s", (_what, change) => {
    expect(OrderCreatedPayload.safeParse({ ...order, ...change }).success).toBe(false);
  });
});

describe("sales.threshold_reached", () => {
  it("accepts the documented payload, and a total exactly on the target", () => {
    expect(SalesThresholdReachedPayload.parse(threshold)).toEqual(threshold);
    expect(SalesThresholdReachedPayload.safeParse({ ...threshold, total: threshold.threshold }).success).toBe(true);
  });

  it.each([
    ["a total below the target", { total: 4_999_999 }],
    ["a month that doesn't exist", { month: "2026-13" }],
    ["a full date as the month", { month: "2026-12-25" }],
    ["a company ID", { org_id: "x" }],
  ])("refuses %s", (_what, change) => {
    expect(SalesThresholdReachedPayload.safeParse({ ...threshold, ...change }).success).toBe(false);
  });
});

describe("the event list", () => {
  // The SDK turns each payload schema into the JSON Schema clients read, and
  // throws if it can't.
  it("can be registered with the SDK's Events extension", () => {
    const events = new EventsExtension();
    for (const [name, { description, payload }] of Object.entries(EVENTS)) {
      expect(() => events.registerEvent(name, { description, payloadSchema: payload, check: () => ({ events: [], cursor: null }) })).not.toThrow();
    }
  });
});
