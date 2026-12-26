import { Client } from "pg";
import { safeLogFields } from "../safe-log.ts";

// The only file in the Worker that imports the Postgres driver (pg). Tools ask
// this module for a connection; they never build one themselves.
//
// In the Worker the connection string is env.HYPERDRIVE.connectionString: it
// points at Hyperdrive, which hands this Client one of its warm, pooled
// connections to Neon, signed in as stockroom_connector. The Node scripts
// (migrations, seeding) pass the owner's direct string from a git-ignored file
// instead, so only they can change the schema.
//
// One Client per request, closed before the request ends. A Worker isolate
// serves many requests at once and can be stopped at any moment, so a pool or a
// client kept in module scope would share one connection between requests and
// leak it when the isolate goes away (book lesson 17.4). Closing it is cheap
// now: Hyperdrive keeps the real connection to Neon open for the next request.

export type Db = Pick<Client, "query">;

export async function withDb<T>(connectionString: string, work: (db: Db) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString });

  // A Client is an EventEmitter. If Neon drops the connection (an idle compute
  // scaling to zero, a network blip), pg emits "error". With no listener, Node's
  // rules turn that into an uncaught exception that kills the whole request.
  // With one, it's just logged, and the query that was running fails normally.
  //
  // Once we have asked to close, the Workers runtime may still report the TLS
  // socket closing ("This socket has been closed."). That is the goodbye we
  // asked for, not a failure, so it isn't logged.
  let closing = false;
  client.on("error", (err) => {
    if (closing) return;
    console.error(JSON.stringify({ db: "postgres client error", ...safeLogFields(err) }));
  });

  await client.connect();
  try {
    return await work(client);
  } finally {
    // Close even if the work failed, so no connection outlives its request.
    closing = true;
    await client.end().catch((err: unknown) => {
      console.error(JSON.stringify({ db: "postgres close failed", ...safeLogFields(err) }));
    });
  }
}
