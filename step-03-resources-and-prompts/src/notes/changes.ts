import type { ServerNotifier } from "@modelcontextprotocol/server";

// The one thing the notes tools need from the handler: a way to say "the list
// of note resources changed". Tools get this, not the whole handler, so they
// can't do anything else with it.
export type NotesChanged = Pick<ServerNotifier, "resourcesChanged">;
