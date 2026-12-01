import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const GetTimeInput = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      'An IANA time zone name such as "Asia/Karachi" or "America/New_York". ' +
        "Leave it out to get the time in UTC.",
    ),
});

const GetTimeOutput = z.object({
  timezone: z.string().describe("The IANA time zone used."),
  localTime: z.string().describe("The current date and time in that zone, human-readable."),
  iso: z.string().describe("The same instant as an ISO 8601 UTC timestamp."),
});

// Intl throws a RangeError for unknown zones, which is how we validate names
// without shipping our own list of time zones.
function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time, in UTC or in a given IANA time zone. " +
        "Use this when the user asks what time or date it is, optionally somewhere specific.",
      inputSchema: GetTimeInput,
      outputSchema: GetTimeOutput,
      // Reads the clock only. Not idempotent, because the answer changes every call.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const timeZone = timezone ?? "UTC";

      // A recoverable error the model can read and fix, rather than a thrown exception.
      if (!isValidTimeZone(timeZone)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${timeZone}" is not a valid IANA time zone. Try a name like "Europe/London" or "Asia/Karachi", or leave timezone out for UTC.`,
            },
          ],
        };
      }

      const now = new Date();
      const localTime = new Intl.DateTimeFormat("en-US", {
        timeZone,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);

      const output = { timezone: timeZone, localTime, iso: now.toISOString() };
      // localTime already ends in "UTC" for UTC, so only name other zones.
      const text = timeZone === "UTC" ? `It is ${localTime}.` : `It is ${localTime} (${timeZone}).`;
      return {
        content: [{ type: "text", text }],
        structuredContent: output,
      };
    },
  );
}
