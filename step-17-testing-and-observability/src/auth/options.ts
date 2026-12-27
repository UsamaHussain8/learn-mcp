import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { BetterAuthOptions } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { safeLogFields, safeText } from "../safe-log";
import { checkName } from "./names";
import { fetchClientMetadataResource } from "./cimd-fetch";
import { isMember, listMemberships } from "./companies";
import { SCOPES } from "./scopes";

// The pages the Worker serves for the OAuth flow (see src/auth/pages.ts).
export const PAGES = {
  signIn: "/sign-in",
  selectCompany: "/select-company",
  consent: "/consent",
  // Not part of the OAuth flow: where an invited person accepts (src/auth/members.ts).
  acceptInvitation: "/accept-invitation",
} as const;

// The organization plugin has some 30 web routes of its own: list the members,
// invite, remove, change a role, create or delete a company. They ask less than
// our tools do, and skip the typed confirmation, the write limit and the audit
// log. Our pages need these three. Every other one, including any a library
// update adds, answers 404 (see hooks below): the tools do that work.
export const ALLOWED_COMPANY_ROUTES: ReadonlySet<string> = new Set([
  "/organization/list", // the company picker
  "/organization/set-active", // choosing a company
  "/organization/accept-invitation", // joining one
]);

export type AuthConfig = {
  db: D1Database;
  secret: string;
  baseURL: string; // the Worker's public origin, e.g. https://learn-mcp-step-17.<you>.workers.dev
};

// All of Better Auth's settings in one place. It takes its inputs as arguments,
// instead of reading the Worker's env, so the Better Auth CLI can load the same
// options in Node to generate the D1 schema (scripts/auth-schema.ts).
export function buildAuthOptions({ db, secret, baseURL }: AuthConfig) {
  return {
    appName: "Stockroom (learn-mcp step 17)",
    // Signs session cookies and the signed OAuth query on the login pages.
    secret,
    // Where the Worker lives. Better Auth adds basePath, so the issuer and every
    // auth endpoint is under <baseURL>/api/auth.
    baseURL,
    basePath: "/api/auth",
    // Better Auth talks to the D1 binding directly. D1 holds auth data only.
    database: db,

    // Email and password sign-in, built in. No email is sent in this step, so
    // addresses aren't verified yet; that is a known gap, not a feature.
    emailAndPassword: { enabled: true, minPasswordLength: 12 },

    // Without this, the library limits nothing here: it turns its limits on
    // only when NODE_ENV is "production", and a Worker doesn't set that.
    // Counted per internet address and route, in D1, because each request may
    // run on a different Worker. A refusal is a 429.
    rateLimit: {
      enabled: true,
      storage: "database",
      // Every route not named below, by its own count.
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/email": { window: 60, max: 5 },
        "/sign-up/email": { window: 60, max: 5 },
        "/change-password": { window: 60, max: 5 },
        // These two come from an app's servers, not the person's computer, and
        // Claude's or ChatGPT's many users share a few addresses. The library's
        // own 5 and 20 a minute could lock out customers who did nothing wrong.
        "/oauth2/register": { window: 60, max: 20 },
        "/oauth2/token": { window: 60, max: 300 },
      },
    },
    advanced: {
      // Cloudflare sets this header itself and overwrites whatever a caller
      // sends. The library's default, x-forwarded-for, can be made up.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    // The library's own messages, through our safe logger: one of them holds
    // the email of someone who signs up twice.
    logger: {
      level: "warn",
      log: (level, message, ...details) =>
        console[level === "error" ? "error" : "warn"](JSON.stringify({ event: "auth_library", level, message: safeText(String(message)), ...(details[0] instanceof Error && safeLogFields(details[0])) })),
    },

    // The jwt plugin's own /token route hands a JWT to any signed-in browser.
    // MCP clients get their tokens from the OAuth token endpoint instead, so we
    // switch that route off.
    disabledPaths: ["/token"],

    plugins: [
      // Signs access tokens as JWTs and publishes the public keys (JWKS), so
      // /mcp can verify a token without a database call. disableSettingJwtHeader
      // stops it adding a JWT header to ordinary session responses.
      jwt({ disableSettingJwtHeader: true }),

      // Companies (tenants), members and roles. Whoever creates a company is
      // its admin, so the only roles we use are admin and member.
      organization({
        creatorRole: "admin",
        // The server sends no email, so the invitation link alone proves
        // nothing about who holds it. Only a signed-in user whose VERIFIED
        // email matches the invitation may accept it (TENANCY.md).
        requireEmailVerificationOnInvitation: true,
        invitationExpiresIn: 7 * 24 * 60 * 60,
        organizationHooks: {
          beforeCreateOrganization: async ({ organization }) => checkName(organization.name),
          beforeUpdateOrganization: async ({ organization }) => checkName(organization.name),
          // Someone who is already in the company can't join it twice.
          beforeAcceptInvitation: async ({ invitation, user }) => {
            if (await isMember(db, user.id, invitation.organizationId)) {
              throw new APIError("BAD_REQUEST", { message: "You are already a member of this company." });
            }
          },
        },
      }),

      // The OAuth 2.1 authorization server for MCP. It serves the discovery
      // metadata, /oauth2/authorize and /oauth2/token, and binds every access
      // token to our /mcp URL (the token's audience).
      mcp({
        resource: `${baseURL}/mcp`,
        scopes: SCOPES,
        loginPage: PAGES.signIn,
        consentPage: PAGES.consent,

        // After sign-in, the user picks which company this connection is for.
        // Someone with one company skips the page. The choice is stored as the
        // consent's reference and copied into the token as org_id below.
        postLogin: {
          page: PAGES.selectCompany,
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const active = typeof session.activeOrganizationId === "string" ? session.activeOrganizationId : null;
            // Never trust the page: re-check the chosen company in D1.
            if (active && (await isMember(db, user.id, active))) {
              if (isContinuation) return false;
              const memberships = await listMemberships(db, user.id);
              if (memberships.length === 1) return false;
            }
            return true;
          },
          consentReferenceId: async ({ user, session }) => {
            const active = typeof session.activeOrganizationId === "string" ? session.activeOrganizationId : null;
            if (!active || !(await isMember(db, user.id, active))) {
              throw new Error("No company was chosen for this connection");
            }
            return active;
          },
        },
        // Puts the chosen company in the access token. Tools read it from
        // the verified token, never from a tool argument.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),

        // Dynamic Client Registration: the fallback the 2026-07-28 spec still
        // allows, for clients that don't support Client ID Metadata Documents.
        // Anyone can register, so a registered client gets only our scopes.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultScopes: SCOPES,
        clientRegistrationAllowedScopes: SCOPES,
      }),

      // Client ID Metadata Documents, the spec's preferred way for a client to
      // identify itself: its client_id is an https URL to its own description,
      // so it never has to register. Claude and ChatGPT both use this.
      cimd({
        fetchClientMetadataResource,
        // MCP 2026-07-28 pins CIMD draft-00, which requires client_name and redirect_uris.
        metadataProfile: "mcp-2026-07-28",
      }),
    ],

    hooks: {
      // Runs before every route. ctx.path is the route the library matched, not
      // the address as typed, so writing the address another way changes nothing.
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path.startsWith("/organization/") && !ALLOWED_COMPANY_ROUTES.has(ctx.path)) {
          throw new APIError("NOT_FOUND", { message: "Not found. Manage your company from Claude or ChatGPT." });
        }
      }),
    },

    databaseHooks: {
      user: {
        update: { before: async (user) => checkName(user.name) },
        create: {
          before: async (user) => checkName(user.name),
          // Every user belongs to a company from their first sign-up: a personal
          // company where they are the admin. They can be invited to others later.
          after: async (user, ctx) => {
            if (!ctx) throw new Error("Cannot create a personal company outside a request");
            const adapter = ctx.context.adapter;
            const company = await adapter.create<Record<string, unknown>, { id: string }>({
              model: "organization",
              data: {
                name: `${user.name || user.email}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                createdAt: new Date(),
              },
            });
            await adapter.create({
              model: "member",
              data: { organizationId: company.id, userId: user.id, role: "admin", createdAt: new Date() },
            });
            // Sign-up can create the first session before this hook runs, so
            // point any session that has no company yet at the new one.
            await adapter.updateMany({
              model: "session",
              where: [
                { field: "userId", value: user.id },
                { field: "activeOrganizationId", value: null },
              ],
              update: { activeOrganizationId: company.id },
            });
          },
        },
      },
      session: {
        create: {
          // Start each new session in the user's first company, so a user with
          // one company never sees the company picker.
          before: async (session) => {
            const [first] = await listMemberships(db, session.userId);
            return { data: { ...session, activeOrganizationId: first?.organizationId ?? null } };
          },
        },
      },
    },
  } satisfies BetterAuthOptions;
}
