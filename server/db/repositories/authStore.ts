/** Implements the AuthStore contract (server/contracts/auth.ts). Sessions store only sha256(token). */
import { and, eq, gt, lt } from 'drizzle-orm';
import type { AuditEventInput, AuthStore, SessionRecord, UserRecord } from '../../contracts/auth';
import type { Db } from '../client';
import { emailTaken } from '../errors';
import { auditEvents, sessions, users } from '../schema';
import { isUniqueViolation, type Clock } from '../util';

type UserRow = typeof users.$inferSelect;
type SessionRow = typeof sessions.$inferSelect;

const toUser = (r: UserRow): UserRecord => ({
  id: r.id,
  email: r.email,
  name: r.name,
  avatarUrl: r.avatarUrl,
  githubId: r.githubId,
  passwordHash: r.passwordHash,
  createdAt: r.createdAt,
});
const toSession = (r: SessionRow): SessionRecord => ({
  id: r.id,
  userId: r.userId,
  expiresAt: r.expiresAt,
  createdAt: r.createdAt,
  lastSeenAt: r.lastSeenAt,
  userAgent: r.userAgent,
});

export interface AuthRepository extends AuthStore {
  /** Housekeeping: removes sessions that expired before `now`. Returns the number removed. */
  deleteExpiredSessions(now?: Date): Promise<number>;
}

export function createAuthRepository(db: Db, clock: Clock = () => new Date()): AuthRepository {
  return {
    async findUserByEmail(email) {
      const [row] = await db.select().from(users).where(eq(users.email, email.trim().toLowerCase())).limit(1);
      return row ? toUser(row) : null;
    },

    async findUserById(id) {
      const [row] = await db.select().from(users).where(eq(users.id, id)).limit(1);
      return row ? toUser(row) : null;
    },

    async createUser(input) {
      try {
        const [row] = await db
          .insert(users)
          .values({ email: input.email.trim().toLowerCase(), name: input.name, passwordHash: input.passwordHash, createdAt: clock() })
          .returning();
        return toUser(row);
      } catch (err) {
        if (isUniqueViolation(err)) throw emailTaken(err);
        throw err;
      }
    },

    async upsertGithubUser(input) {
      // One atomic statement: concurrent first logins cannot create two users or lose an update.
      const [row] = await db
        .insert(users)
        .values({ githubId: input.githubId, name: input.name ?? input.login, avatarUrl: input.avatarUrl, createdAt: clock() })
        .onConflictDoUpdate({ target: users.githubId, set: { name: input.name ?? input.login, avatarUrl: input.avatarUrl } })
        .returning();
      return toUser(row);
    },

    async createSession(input) {
      const now = clock();
      const [row] = await db
        .insert(sessions)
        .values({
          tokenHash: input.tokenHash,
          userId: input.userId,
          expiresAt: input.expiresAt,
          userAgent: input.userAgent,
          createdAt: now,
          lastSeenAt: now,
        })
        .returning();
      return toSession(row);
    },

    async findSession(tokenHash) {
      // Expiry is enforced inside the query: an expired session is indistinguishable from an unknown one.
      const [row] = await db
        .select({ session: sessions, user: users })
        .from(sessions)
        .innerJoin(users, eq(users.id, sessions.userId))
        .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, clock())))
        .limit(1);
      return row ? { session: toSession(row.session), user: toUser(row.user) } : null;
    },

    async touchSession(tokenHash, now) {
      await db.update(sessions).set({ lastSeenAt: now }).where(eq(sessions.tokenHash, tokenHash));
    },

    async deleteSession(tokenHash) {
      await db.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
    },

    async deleteAllSessions(userId) {
      const rows = await db.delete(sessions).where(eq(sessions.userId, userId)).returning({ id: sessions.id });
      return rows.length;
    },

    async updatePasswordHash(userId, passwordHash) {
      await db.update(users).set({ passwordHash }).where(eq(users.id, userId));
    },

    async recordAudit(event: AuditEventInput) {
      await db.insert(auditEvents).values({
        userId: event.userId,
        eventType: event.eventType,
        resourceType: event.resourceType ?? null,
        resourceId: event.resourceId ?? null,
        requestId: event.requestId ?? null,
        ipHash: event.ipHash ?? null,
        metadata: event.metadata ?? null,
        createdAt: clock(),
      });
    },

    async deleteExpiredSessions(now = clock()) {
      const rows = await db.delete(sessions).where(lt(sessions.expiresAt, now)).returning({ id: sessions.id });
      return rows.length;
    },
  };
}
