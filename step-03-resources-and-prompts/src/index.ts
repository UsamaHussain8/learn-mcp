import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. It holds no request data: it only knows
// how to turn each request into a fresh server via the createServer factory.
// The factory hands each server the handler's notify controls, which publish
// change events (such as "the resource list changed") to any subscriptions/listen
// stream open on this same handler, in this same Worker isolate.
const handler: StatelessMcpHandler = createMcpHandler(() => createServer(handler.notify), { route: "/mcp" });

// The default export must be an object with fetch, not the handler itself,
// because Wrangler treats a default-exported function as a WorkerEntrypoint.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
