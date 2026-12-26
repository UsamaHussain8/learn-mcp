import { readRequestBody } from "@modelcontextprotocol/server";

// THE ONE PLACE THIS SERVER TREATS ONE APP DIFFERENTLY (step 16).
//
// MCP's way to say "this app needs more access" is HTTP 403 with
// error="insufficient_scope". Claude reads it and asks the person. ChatGPT
// reads that 403 as an expired connection, and its Reconnect button then fails.
// OpenAI's guide asks for the same refusal in another envelope: a normal tool
// result, marked as an error, with the header's text under
// _meta["mcp/www_authenticate"].
// https://developers.openai.com/apps-sdk/build/auth (Triggering authentication UI)
//
// Only the envelope changes. The tool has been refused before this runs and
// nothing here can allow it. Every other app gets the standard 403.

// The app's ID comes from the verified token, never from a header anyone can
// set. For an app identified by its web address, Better Auth read that address
// itself when the app connected, so another app can't claim this one.
export function isChatGpt(clientId: string): boolean {
  return URL.canParse(clientId) && new URL(clientId).origin === "https://chatgpt.com";
}

/** Runs the request, and turns a "needs more access" 403 for a tool call into the result ChatGPT understands. */
export async function answerChatGpt(request: Request, run: (request: Request) => Promise<Response>): Promise<Response> {
  const copy = request.clone();
  const response = await run(request);
  const challenge = response.headers.get("WWW-Authenticate");
  if (response.status !== 403 || !challenge?.includes('error="insufficient_scope"')) {
    await copy.body?.cancel();
    return response;
  }
  const read = await readRequestBody(copy);
  if (read.tooLarge) return response;
  const call = JSON.parse(read.text) as { id?: unknown; method?: unknown };
  if (call.method !== "tools/call") return response;
  await response.body?.cancel();
  const why = /error_description="([^"]*)"/.exec(challenge)?.[1] ?? "This connection needs more access. Connect again and allow it.";
  return Response.json({
    jsonrpc: "2.0",
    id: call.id,
    result: { resultType: "complete", isError: true, content: [{ type: "text", text: why }], _meta: { "mcp/www_authenticate": [challenge] } },
  });
}
