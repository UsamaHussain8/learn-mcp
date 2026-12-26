import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// Builds and runs the Worker. The Cloudflare Vite plugin reads
// cloudflare.config.ts, runs the Worker in the Workers runtime under `cf dev`
// and builds it for `cf deploy`.
export default defineConfig({
	plugins: [cloudflare()],
	resolve: {
		alias: {
			// Better Auth imports "zod/v4" while our code and the MCP SDK import "zod".
			// Both are the same Zod 4, but the bundler would include them as two copies,
			// and the Worker then fails at startup with "ZodLazy is not a constructor".
			// The alias makes the bundle use one copy. vitest.config.ts has the same alias.
			"zod/v4": "zod",
		},
	},
});
