import { randomUUID } from 'node:crypto';
import type { AuditEventInput, AuthStore, SessionRecord, UserRecord } from '../../server/contracts/auth';

/** In-memory AuthStore for tests. Mirrors the contract: unique email (code 'EMAIL_TAKEN'), sessions keyed by token hash. */
export class FakeAuthStore implements AuthStore {
  users = new Map<string, UserRecord>();
  sessions = new Map<string, SessionRecord & { tokenHash: string }>();
  audit: AuditEventInput[] = [];
  touches: string[] = [];
  failAudit = false;

  constructor(private readonly clock: () => Date = () => new Date()) {}

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    return [...this.users.values()].find(u => u.email === email) ?? null;
  }
  async findUserById(id: string): Promise<UserRecord | null> {
    return this.users.get(id) ?? null;
  }
  async createUser(input: { email: string; name: string | null; passwordHash: string }): Promise<UserRecord> {
    if (await this.findUserByEmail(input.email)) throw Object.assign(new Error('duplicate email'), { code: 'EMAIL_TAKEN' });
    const u: UserRecord = {
      id: randomUUID(),
      email: input.email,
      name: input.name,
      avatarUrl: null,
      githubId: null,
      passwordHash: input.passwordHash,
      createdAt: this.clock(),
    };
    this.users.set(u.id, u);
    return u;
  }
  async upsertGithubUser(input: { githubId: string; login: string; name: string | null; avatarUrl: string | null }): Promise<UserRecord> {
    const existing = [...this.users.values()].find(u => u.githubId === input.githubId);
    if (existing) return existing;
    const u: UserRecord = {
      id: randomUUID(),
      email: null,
      name: input.name ?? input.login,
      avatarUrl: input.avatarUrl,
      githubId: input.githubId,
      passwordHash: null,
      createdAt: this.clock(),
    };
    this.users.set(u.id, u);
    return u;
  }
  async createSession(input: { tokenHash: string; userId: string; expiresAt: Date; userAgent: string | null }): Promise<SessionRecord> {
    const s = {
      id: randomUUID(),
      tokenHash: input.tokenHash,
      userId: input.userId,
      expiresAt: input.expiresAt,
      createdAt: this.clock(),
      lastSeenAt: this.clock(),
      userAgent: input.userAgent,
    };
    this.sessions.set(input.tokenHash, s);
    return s;
  }
  async findSession(tokenHash: string): Promise<{ session: SessionRecord; user: UserRecord } | null> {
    const s = this.sessions.get(tokenHash);
    const user = s ? this.users.get(s.userId) : undefined;
    return s && user ? { session: s, user } : null;
  }
  async touchSession(tokenHash: string, now: Date): Promise<void> {
    this.touches.push(tokenHash);
    const s = this.sessions.get(tokenHash);
    if (s) s.lastSeenAt = now;
  }
  async deleteSession(tokenHash: string): Promise<void> {
    this.sessions.delete(tokenHash);
  }
  async updatePasswordHash(userId: string, passwordHash: string): Promise<void> {
    for (const u of this.users.values()) if (u.id === userId) u.passwordHash = passwordHash;
  }
  async deleteAllSessions(userId: string): Promise<number> {
    let n = 0;
    for (const [k, s] of this.sessions) {
      if (s.userId === userId) {
        this.sessions.delete(k);
        n++;
      }
    }
    return n;
  }
  async recordAudit(event: AuditEventInput): Promise<void> {
    if (this.failAudit) throw new Error('audit store down');
    this.audit.push(event);
  }
}
