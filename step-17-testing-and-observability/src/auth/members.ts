import { env } from "cloudflare:workers";
import { userStateFor } from "../state/user-state-stub";
import { safeLogFields } from "../answers/errors";
import type { Tenant } from "../tenant/tenant";
import { auth } from "./auth";
import { findMemberByEmail, findPendingInvitation } from "./companies";

// Inviting and removing members, for the invite_member and remove_member tools.
//
// Better Auth's organization plugin has endpoints for these, but they expect a
// signed-in BROWSER session, not the access token an MCP client holds. So the
// tools write through Better Auth's own database adapter instead (the same
// tables and rules the plugin uses), always for tenant.orgId, the company the
// verified token speaks for. The tools check the caller's admin role
// themselves before calling anything here.
//
// The invitee accepts on a signed-in page of this server (/accept-invitation),
// through the plugin's own accept endpoint, which requires their verified
// email to match the invitation (requireEmailVerificationOnInvitation in
// src/auth/options.ts). The server sends no email: the admin shares the link.

// How long an invitation stays open. The plugin uses the same value (options.ts).
export const INVITATION_TTL_SECONDS = 7 * 24 * 60 * 60;

export type InviteRole = "member" | "admin";
export type InviteResult =
  | { status: "invited" | "already_invited"; invitationId: string; email: string; role: string; expiresAt: string; acceptUrl: string }
  | { status: "already_member"; email: string };

function acceptUrl(invitationId: string): string {
  return `${env.BETTER_AUTH_URL}/accept-invitation?id=${encodeURIComponent(invitationId)}`;
}

export async function inviteMember(tenant: Tenant, email: string, role: InviteRole): Promise<InviteResult> {
  const normalized = email.trim().toLowerCase();
  if (await findMemberByEmail(env.DB, tenant.orgId, normalized)) return { status: "already_member", email: normalized };

  const { adapter } = await auth.$context;
  const expiresAt = new Date(Date.now() + INVITATION_TTL_SECONDS * 1000);

  // Inviting again renews the open invitation (same link, new expiry and role)
  // instead of piling up copies: the call is safe to repeat.
  const open = await findPendingInvitation(env.DB, tenant.orgId, normalized);
  if (open) {
    await adapter.update({
      model: "invitation",
      where: [
        { field: "id", value: open.id },
        { field: "organizationId", value: tenant.orgId },
      ],
      update: { expiresAt, role },
    });
    return { status: "already_invited", invitationId: open.id, email: normalized, role, expiresAt: expiresAt.toISOString(), acceptUrl: acceptUrl(open.id) };
  }

  const created = await adapter.create<Record<string, unknown>, { id: string }>({
    model: "invitation",
    data: {
      organizationId: tenant.orgId,
      email: normalized,
      role,
      status: "pending",
      expiresAt,
      createdAt: new Date(),
      inviterId: tenant.userId,
    },
  });
  return { status: "invited", invitationId: created.id, email: normalized, role, expiresAt: expiresAt.toISOString(), acceptUrl: acceptUrl(created.id) };
}

export type RemovalTarget = { email: string; name: string; role: string };
export type RemoveResult =
  | { status: "not_found" }
  | { status: "self" }
  | { status: "preview" | "removed"; member: RemovalTarget };

// Removes one member from the tenant's company. Without confirmed it only
// says who would be removed. Their very next /mcp call is refused, because
// resolveTenant checks membership on every request (src/tenant/tenant.ts).
// Their refresh tokens for this company are revoked too, and their browser
// sessions stop pointing at it, so nothing they hold keeps it as their company.
export async function removeMember(tenant: Tenant, email: string, confirmed: boolean): Promise<RemoveResult> {
  const target = await findMemberByEmail(env.DB, tenant.orgId, email.trim());
  if (!target) return { status: "not_found" };
  // An admin can't remove themselves here: another admin has to, so a company
  // can never lose its last admin by accident.
  if (target.userId === tenant.userId) return { status: "self" };
  const member = { email: email.trim().toLowerCase(), name: target.name, role: target.role };
  if (!confirmed) return { status: "preview", member };

  const { adapter } = await auth.$context;
  await adapter.delete({
    model: "member",
    where: [
      { field: "id", value: target.memberId },
      { field: "organizationId", value: tenant.orgId },
    ],
  });
  await adapter.updateMany({
    model: "oauthRefreshToken",
    where: [
      { field: "userId", value: target.userId },
      { field: "referenceId", value: tenant.orgId },
    ],
    update: { revoked: new Date() },
  });
  await adapter.updateMany({
    model: "session",
    where: [
      { field: "userId", value: target.userId },
      { field: "activeOrganizationId", value: tenant.orgId },
    ],
    update: { activeOrganizationId: null },
  });
  // What they left behind in this company: an unsaved draft and event
  // subscriptions. Both are refused to a non-member anyway, but would come back
  // to life if the person were invited again. They are already removed, so a
  // failure here is logged and doesn't undo that.
  try {
    const state = userStateFor({ orgId: tenant.orgId, userId: target.userId });
    await state.dropSubscriptions();
    await state.clearDraft();
  } catch (err) {
    console.error(JSON.stringify({ event: "removed_member_state_not_cleared", orgId: tenant.orgId, userId: target.userId, requestId: tenant.requestId, ...safeLogFields(err) }));
  }
  return { status: "removed", member };
}
