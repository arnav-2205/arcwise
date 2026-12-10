import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import type { DataLayer } from '../../server/db';
import { auditEvents } from '../../server/db/schema';
import { createTestDataLayer } from '../support/testDb';

let data: DataLayer;
let now = new Date('2026-06-01T00:00:00.000Z');

beforeAll(async () => {
  ({ data } = await createTestDataLayer({ clock: () => now }));
});
afterAll(async () => {
  await data.close();
});

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const hours = (n: number) => new Date(now.getTime() + n * 3_600_000);

describe('users', () => {
  it('stores emails lowercase, finds by any casing and maps duplicates to EMAIL_TAKEN', async () => {
    const u = await data.auth.createUser({ email: '  Ada@Example.COM ', name: 'Ada', passwordHash: 'hash' });
    expect(u.email).toBe('ada@example.com');
    expect((await data.auth.findUserByEmail('ADA@example.com'))!.id).toBe(u.id);
    expect((await data.auth.findUserById(u.id))!.passwordHash).toBe('hash');
    expect(await data.auth.findUserByEmail('nobody@example.com')).toBeNull();
    await expect(data.auth.createUser({ email: 'ada@example.com', name: null, passwordHash: 'x' })).rejects.toMatchObject({
      code: 'EMAIL_TAKEN',
    });
  });

  it('upsertGithubUser is idempotent, refreshes profile fields, and works without an email', async () => {
    const a = await data.auth.upsertGithubUser({ githubId: '42', login: 'octo', name: null, avatarUrl: 'http://a/1.png' });
    expect(a).toMatchObject({ githubId: '42', email: null, name: 'octo', avatarUrl: 'http://a/1.png' });
    const b = await data.auth.upsertGithubUser({ githubId: '42', login: 'octo', name: 'The Octocat', avatarUrl: 'http://a/2.png' });
    expect(b.id).toBe(a.id);
    expect(b).toMatchObject({ name: 'The Octocat', avatarUrl: 'http://a/2.png' });
    const racing = await Promise.all(
      Array.from({ length: 6 }, () => data.auth.upsertGithubUser({ githubId: '99', login: 'race', name: null, avatarUrl: null })),
    );
    expect(new Set(racing.map(r => r.id)).size).toBe(1);
  });
});

describe('sessions', () => {
  it('resolves a session by token hash until it expires, and never stores the raw token', async () => {
    const u = await data.auth.createUser({ email: 's1@example.com', name: null, passwordHash: 'h' });
    const token = 'raw-token-value';
    const s = await data.auth.createSession({ tokenHash: sha(token), userId: u.id, expiresAt: hours(24), userAgent: 'vitest' });
    expect(s).toMatchObject({ userId: u.id, userAgent: 'vitest' });

    const found = await data.auth.findSession(sha(token));
    expect(found!.user.id).toBe(u.id);
    expect(found!.session.id).toBe(s.id);
    expect(await data.auth.findSession(token)).toBeNull(); // the raw token is not a lookup key

    now = hours(23);
    expect(await data.auth.findSession(sha(token))).not.toBeNull();
    now = hours(25); // 1 hour past expiry
    expect(await data.auth.findSession(sha(token))).toBeNull();
    expect(await data.auth.deleteExpiredSessions()).toBe(1);
    now = new Date('2026-06-01T00:00:00.000Z');
  });

  it('touchSession updates last_seen, deleteSession revokes one, deleteAllSessions revokes all of a user only', async () => {
    const u = await data.auth.createUser({ email: 's2@example.com', name: null, passwordHash: 'h' });
    const other = await data.auth.createUser({ email: 's3@example.com', name: null, passwordHash: 'h' });
    for (const t of ['a', 'b', 'c'])
      await data.auth.createSession({ tokenHash: sha('t' + t), userId: u.id, expiresAt: hours(1), userAgent: null });
    await data.auth.createSession({ tokenHash: sha('other'), userId: other.id, expiresAt: hours(1), userAgent: null });

    const later = new Date(now.getTime() + 90_000);
    await data.auth.touchSession(sha('ta'), later);
    expect((await data.auth.findSession(sha('ta')))!.session.lastSeenAt).toEqual(later);

    await data.auth.deleteSession(sha('ta'));
    expect(await data.auth.findSession(sha('ta'))).toBeNull();
    expect(await data.auth.deleteAllSessions(u.id)).toBe(2);
    expect(await data.auth.findSession(sha('tb'))).toBeNull();
    expect(await data.auth.findSession(sha('other'))).not.toBeNull();
  });

  it('rejects two sessions with the same token hash', async () => {
    const u = await data.auth.createUser({ email: 's4@example.com', name: null, passwordHash: 'h' });
    await data.auth.createSession({ tokenHash: 'dup', userId: u.id, expiresAt: hours(1), userAgent: null });
    await expect(data.auth.createSession({ tokenHash: 'dup', userId: u.id, expiresAt: hours(1), userAgent: null })).rejects.toThrow();
  });
});

describe('audit', () => {
  it('records events with hashed ip and metadata, and tolerates a null user', async () => {
    const u = await data.auth.createUser({ email: 'a1@example.com', name: null, passwordHash: 'h' });
    await data.auth.recordAudit({
      userId: u.id,
      eventType: 'auth.login',
      requestId: 'req-1',
      ipHash: 'abc',
      metadata: { method: 'password' },
    });
    await data.auth.recordAudit({ userId: null, eventType: 'auth.login_failed', resourceType: 'user', resourceId: 'x' });
    const rows = await data.handle.db.select().from(auditEvents).where(eq(auditEvents.userId, u.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ eventType: 'auth.login', requestId: 'req-1', ipHash: 'abc', metadata: { method: 'password' } });
    const anon = await data.handle.db.select().from(auditEvents).where(eq(auditEvents.eventType, 'auth.login_failed'));
    expect(anon[0].userId).toBeNull();
  });
});

describe('updatePasswordHash', () => {
  it('replaces the stored hash for that user only', async () => {
    const a = await data.auth.createUser({ email: 'rehash-a@example.com', name: null, passwordHash: 'old' });
    const b = await data.auth.createUser({ email: 'rehash-b@example.com', name: null, passwordHash: 'keep' });
    await data.auth.updatePasswordHash(a.id, 'new');
    expect((await data.auth.findUserById(a.id))!.passwordHash).toBe('new');
    expect((await data.auth.findUserById(b.id))!.passwordHash).toBe('keep');
  });
});
