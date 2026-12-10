/**
 * CONTRACT: what authentication code (server/authn) needs from persistence (server/db). Lead-owned.
 * Sessions are server-side: the browser cookie carries a random token; only sha256(token) is stored.
 */
export interface UserRecord {
  id: string;
  email: string | null;
  name: string | null;
  avatarUrl: string | null;
  githubId: string | null;
  passwordHash: string | null;
  createdAt: Date;
}

export interface SessionRecord {
  id: string;
  userId: string;
  expiresAt: Date;
  createdAt: Date;
  lastSeenAt: Date;
  userAgent: string | null;
}

export interface AuditEventInput {
  userId: string | null;
  eventType: string; // 'auth.signup' | 'auth.login' | 'auth.login_failed' | 'auth.logout' | 'analysis.create' | 'analysis.delete' | 'key.save' | ...
  resourceType?: string;
  resourceId?: string;
  requestId?: string;
  /** Hashed client address (never the raw IP). */
  ipHash?: string;
  metadata?: Record<string, unknown>;
}

export interface AuthStore {
  findUserByEmail(email: string): Promise<UserRecord | null>;
  findUserById(id: string): Promise<UserRecord | null>;
  /** Throws a unique-violation-mapped error (code 'EMAIL_TAKEN') when the email exists. */
  createUser(input: { email: string; name: string | null; passwordHash: string }): Promise<UserRecord>;
  upsertGithubUser(input: { githubId: string; login: string; name: string | null; avatarUrl: string | null }): Promise<UserRecord>;
  createSession(input: { tokenHash: string; userId: string; expiresAt: Date; userAgent: string | null }): Promise<SessionRecord>;
  findSession(tokenHash: string): Promise<{ session: SessionRecord; user: UserRecord } | null>;
  touchSession(tokenHash: string, now: Date): Promise<void>;
  deleteSession(tokenHash: string): Promise<void>;
  deleteAllSessions(userId: string): Promise<number>;
  /** Replace the stored password hash (rehash-on-login after a cost upgrade). */
  updatePasswordHash(userId: string, passwordHash: string): Promise<void>;
  recordAudit(event: AuditEventInput): Promise<void>;
}
