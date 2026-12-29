// Builds every widget into one self-contained HTML file in dist-widgets/:
//   widgets/orders-table/ -> dist-widgets/orders-table.html, and so on.
// src/widgets/resources.ts imports those files as text and serves them as
// ui:// resources. Run with `npm run build:widgets` (dev, test and deploy run
// it first). Plain Node and Vite's own API, so it works on Windows, macOS and Linux.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build } from "vite";

// The widgets to build. Add a folder under widgets/ and its name here.
export const WIDGETS = ["orders-table", "sales-chart", "order-form", "task-status"] as const;

const stepDir = join(import.meta.dirname, "..");
const widgetsDir = join(stepDir, "widgets");
const outDir = join(stepDir, "dist-widgets");

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

for (const name of WIDGETS) {
  const tempDir = join(outDir, `.build-${name}`);
  await build({
    configFile: join(widgetsDir, "vite.config.ts"),
    root: join(widgetsDir, name),
    logLevel: "warn",
    build: { outDir: tempDir },
  });
  const file = join(outDir, `${name}.html`);
  await rename(join(tempDir, "index.html"), file);
  await rm(tempDir, { recursive: true, force: true });

  // A widget must be ONE file: anything that still loads a script or a
  // stylesheet from elsewhere would fail in the host's sandboxed iframe.
  const html = await readFile(file, "utf8");
  if (/<script[^>]+\bsrc=|<link[^>]+rel=["']?stylesheet/i.test(html)) {
    throw new Error(`${name}.html still loads an external script or stylesheet.`);
  }
  // Stamp the file with a hash of its own contents. src/widgets/resources.ts
  // puts it in the widget's address, so a changed widget gets a new address.
  const version = createHash("sha256").update(html).digest("hex").slice(0, 12);
  if (!html.includes("<head>")) throw new Error(`${name}.html has no <head> to put its version in.`);
  await writeFile(file, html.replace("<head>", `<head>\n    <meta name="widget-version" content="${version}" />`));
  const { size } = await stat(file);
  console.log(`dist-widgets/${name}.html  ${(size / 1024).toFixed(1)} KB  version ${version}`);
}
