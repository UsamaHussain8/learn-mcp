import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// Builds ONE widget into ONE self-contained HTML file: its JavaScript and CSS
// are inlined, because a host renders a widget from the ui:// resource's text
// in a sandboxed iframe that can't load files from our server.
// scripts/build-widgets.ts calls this once per widget, setting `root` to the
// widget's folder and `build.outDir` to dist-widgets/<name>.
// This is a browser build, separate from the Worker's (vite.config.ts in the
// step folder): it must not use the Cloudflare plugin.
export default defineConfig({
  plugins: [react(), viteSingleFile()],
  build: {
    target: "es2022",
    // Inline every asset, however large, so nothing is fetched at run time.
    assetsInlineLimit: Number.MAX_SAFE_INTEGER,
    cssCodeSplit: false,
    emptyOutDir: true,
  },
});
