// Small read-only helpers over Better Auth's organization tables in D1.
// Better Auth calls a company an "organization"; we say "company" everywhere
// else, because that's what Stockroom's customers are.

export type Membership = { organizationId: string; role: string };

// Every company the user belongs to, oldest first, read fresh from D1.
export async function listMemberships(db: D1Database, userId: string): Promise<Membership[]> {
  const { results } = await db
    .prepare('SELECT "organizationId", "role" FROM "member" WHERE "userId" = ? ORDER BY "createdAt"')
    .bind(userId)
    .all<Membership>();
  return results;
}

// True only if the user is a member of that company right now.
export async function isMember(db: D1Database, userId: string, organizationId: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 AS "ok" FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
    .bind(userId, organizationId)
    .first<{ ok: number }>();
  return row !== null;
}

export type CompanyMember = { userId: string; name: string; email: string; role: string; joinedAt: string };

// One page of a company's members, oldest first. The company always comes from
// the verified caller, so this can only ever list the caller's own company.
// Fetches one extra row to know whether another page exists.
export async function listCompanyMembers(
  db: D1Database,
  organizationId: string,
  options: { limit: number; offset: number },
): Promise<{ members: CompanyMember[]; hasMore: boolean }> {
  const { results } = await db
    .prepare(
      `SELECT u."id" AS "userId", u."name" AS "name", u."email" AS "email", m."role" AS "role", m."createdAt" AS "joinedAt"
       FROM "member" m JOIN "user" u ON u."id" = m."userId"
       WHERE m."organizationId" = ?
       ORDER BY m."createdAt", m."id"
       LIMIT ? OFFSET ?`,
    )
    .bind(organizationId, options.limit + 1, options.offset)
    .all<CompanyMember>();
  return { members: results.slice(0, options.limit), hasMore: results.length > options.limit };
}

export type MyCompany = { organizationId: string; name: string; role: string };

// Every company the user belongs to, with its name, oldest membership first.
// Read fresh from D1, so a company they were just added to or removed from
// shows up (or doesn't) straight away.
export async function listMyCompanies(db: D1Database, userId: string): Promise<MyCompany[]> {
  const { results } = await db
    .prepare(
      `SELECT m."organizationId" AS "organizationId", o."name" AS "name", m."role" AS "role"
       FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
       WHERE m."userId" = ?
       ORDER BY m."createdAt", m."id"`,
    )
    .bind(userId)
    .all<MyCompany>();
  return results;
}

export type MemberByEmail = { memberId: string; userId: string; name: string; role: string };

// One member of one company, found by their email. The company always comes
// from the verified tenant, so this can only ever find someone in it.
export async function findMemberByEmail(db: D1Database, organizationId: string, email: string): Promise<MemberByEmail | null> {
  return db
    .prepare(
      `SELECT m."id" AS "memberId", u."id" AS "userId", u."name" AS "name", m."role" AS "role"
       FROM "member" m JOIN "user" u ON u."id" = m."userId"
       WHERE m."organizationId" = ? AND lower(u."email") = lower(?)`,
    )
    .bind(organizationId, email)
    .first<MemberByEmail>();
}

/** The name of one current member of this company, for showing to its admin. */
export async function findMemberName(db: D1Database, organizationId: string, userId: string): Promise<string | null> {
  const row = await db
    .prepare('SELECT u."name" AS "name" FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ? AND m."userId" = ?')
    .bind(organizationId, userId)
    .first<{ name: string }>();
  return row?.name ?? null;
}

export type PendingInvitation = { id: string; role: string; expiresAt: string };

// The company's open invitation for this email, if there is one.
export async function findPendingInvitation(db: D1Database, organizationId: string, email: string): Promise<PendingInvitation | null> {
  return db
    .prepare(
      `SELECT "id", "role", "expiresAt" FROM "invitation"
       WHERE "organizationId" = ? AND lower("email") = lower(?) AND "status" = 'pending'
       ORDER BY "createdAt" DESC LIMIT 1`,
    )
    .bind(organizationId, email)
    .first<PendingInvitation>();
}
