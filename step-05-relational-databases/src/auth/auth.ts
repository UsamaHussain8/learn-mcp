import { betterAuth } from "better-auth";
import { env } from "cloudflare:workers";
import { buildAuthOptions } from "./options";

// One Better Auth instance for the whole Worker, created when the Worker starts.
// It holds configuration only: users, sessions and clients live in D1, so
// nothing about a request is kept in memory between requests.
export const auth = betterAuth(
  buildAuthOptions({
    db: env.DB,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
  }),
);
