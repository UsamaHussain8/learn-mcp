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
