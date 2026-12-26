import type { McpUiHostContext, McpUiToolResultNotification } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";

type ToolResult = McpUiToolResultNotification["params"];
type Insets = NonNullable<McpUiHostContext["safeAreaInsets"]>;

/**
 * Connects a widget to its host with the standard MCP Apps API (no
 * client-specific calls), applies the host's theme, and keeps the latest tool
 * input and result. Every widget uses this one hook, so they all connect the
 * same way.
 */
export function useStockroomApp(name: string) {
  const [toolInput, setToolInput] = useState<Record<string, unknown> | null>(null);
  const [toolResult, setToolResult] = useState<ToolResult | null>(null);
  const [toolCancelled, setToolCancelled] = useState(false);
  const { app, isConnected, error } = useApp({
    appInfo: { name: `stockroom-${name}`, version: "0.1.0" },
    capabilities: {},
    // The iframe grows and shrinks with the content (the default, said out loud).
    autoResize: true,
    onAppCreated: (created) => {
      // Registered before connecting, so the first input and result aren't missed.
      created.addEventListener("toolinput", (input) => setToolInput(input.arguments ?? {}));
      created.addEventListener("toolresult", (result) => setToolResult(result));
      // The user or the host stopped the tool call, so no result will come.
      created.addEventListener("toolcancelled", () => setToolCancelled(true));
    },
  });

  // The host's colours, fonts and light or dark theme (data-theme on <html>),
  // as CSS variables that theme.css reads.
  useHostStyles(app, app?.getHostContext());

  // Keep clear of notches and the host's own controls: the safe-area insets
  // become padding on <body>, now and whenever the host context changes.
  useEffect(() => {
    if (!app) return;
    const apply = (insets: Insets | undefined) => {
      const style = document.body.style;
      style.setProperty("--sr-safe-top", `${insets?.top ?? 0}px`);
      style.setProperty("--sr-safe-right", `${insets?.right ?? 0}px`);
      style.setProperty("--sr-safe-bottom", `${insets?.bottom ?? 0}px`);
      style.setProperty("--sr-safe-left", `${insets?.left ?? 0}px`);
    };
    apply(app.getHostContext()?.safeAreaInsets);
    const onChange = (ctx: McpUiHostContext) => {
      if (ctx.safeAreaInsets) apply(ctx.safeAreaInsets);
    };
    app.addEventListener("hostcontextchanged", onChange);
    return () => app.removeEventListener("hostcontextchanged", onChange);
  }, [app]);

  return { app, isConnected, error, toolInput, toolResult, toolCancelled };
}
