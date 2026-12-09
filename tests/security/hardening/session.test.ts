import { describe, expect, it } from 'vitest';
import {
  endSession,
  hashToken,
  isWellFormedToken,
  issueSession,
  newToken,
  parseCookies,
  resolveSession,
  SESSION_ABSOLUTE_MS,
  SESSION_IDLE_MS,
  sessionCookieName,
  TOUCH_INTERVAL_MS,
} from '../../../server/authn/session';
import { FakeAuthStore } from '../../support/fakeAuthStore';

const T0 = new Date('2026-01-01T00:00:00Z');
const at = (ms: number) => new Date(T0.getTime() + ms);

async function setup() {
  const store = new FakeAuthStore(() => T0);
  const user = await store.createUser({ email: 'a@b.co', name: null, passwordHash: 'x' });
  const { token } = await issueSession(store, user.id, 'UA/1.0', T0);
  return { store, user, token };
}

describe('session tokens', () => {
  it('are 32 random bytes in base64url and unique', () => {
    const a = newToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(a, 'base64url')).toHaveLength(32);
    expect(newToken()).not.toBe(a);
    expect(isWellFormedToken(a)).toBe(true);
    expect(isWellFormedToken(a + 'x')).toBe(false);
    expect(isWellFormedToken('')).toBe(false);
  });

  it('stores only sha256(token), never the token', async () => {
    const { store, token } = await setup();
    const keys = [...store.sessions.keys()];
    expect(keys).toEqual([hashToken(token)]);
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify([...store.sessions.values()])).not.toContain(token);
  });

  it('has an absolute lifetime of 30 days recorded at creation', async () => {
    const { store, token } = await setup();
    expect(store.sessions.get(hashToken(token))?.expiresAt.getTime()).toBe(T0.getTime() + SESSION_ABSOLUTE_MS);
    expect(SESSION_ABSOLUTE_MS).toBe(30 * 86_400_000);
    expect(SESSION_IDLE_MS).toBe(14 * 86_400_000);
  });
});

describe('resolveSession', () => {
  it('returns the user and session for a valid token', async () => {
    const { store, token, user } = await setup();
    const r = await resolveSession(store, token, at(1000));
    expect(r?.user.id).toBe(user.id);
    expect(r?.tokenHash).toBe(hashToken(token));
  });

  it('rejects malformed tokens without touching the store', async () => {
    const { store } = await setup();
    let lookups = 0;
    const orig = store.findSession.bind(store);
    store.findSession = async h => {
      lookups++;
      return orig(h);
    };
    for (const bad of [undefined, '', 'short', 'x'.repeat(44), '../../etc/passwd', 'a'.repeat(42) + '%']) {
      expect(await resolveSession(store, bad, T0)).toBeNull();
    }
    expect(lookups).toBe(0);
  });

  it('returns null for an unknown but well-formed token', async () => {
    const { store } = await setup();
    expect(await resolveSession(store, newToken(), T0)).toBeNull();
  });

  it('expires at the absolute limit even if the session is in constant use, and deletes the row', async () => {
    const { store, token } = await setup();
    // keep it active every 10 days so the idle rule never fires
    for (let d = 10; d < 30; d += 10) expect(await resolveSession(store, token, at(d * 86_400_000))).not.toBeNull();
    expect(await resolveSession(store, token, at(SESSION_ABSOLUTE_MS))).toBeNull();
    expect(store.sessions.size).toBe(0);
  });

  it('expires after 14 idle days and not before', async () => {
    const { store, token } = await setup();
    expect(await resolveSession(store, token, at(SESSION_IDLE_MS - 1000))).not.toBeNull();
    // that call touched lastSeenAt; idle is measured from there
    const { store: s2, token: t2 } = await setup();
    expect(await resolveSession(s2, t2, at(SESSION_IDLE_MS))).toBeNull();
    expect(s2.sessions.size).toBe(0);
  });

  it('throttles lastSeenAt writes to once a minute', async () => {
    const { store, token } = await setup();
    await resolveSession(store, token, at(10_000));
    await resolveSession(store, token, at(TOUCH_INTERVAL_MS - 1));
    expect(store.touches).toHaveLength(0);
    await resolveSession(store, token, at(TOUCH_INTERVAL_MS));
    expect(store.touches).toHaveLength(1);
    await resolveSession(store, token, at(TOUCH_INTERVAL_MS + 30_000)); // within a minute of the previous touch
    expect(store.touches).toHaveLength(1);
    await resolveSession(store, token, at(2 * TOUCH_INTERVAL_MS));
    expect(store.touches).toHaveLength(2);
  });

  it('a touch extends the idle window (sliding)', async () => {
    const { store, token } = await setup();
    const day = 86_400_000;
    for (let d = 10; d <= 28; d += 9) expect(await resolveSession(store, token, at(d * day))).not.toBeNull();
  });
});

describe('logout and revocation', () => {
  it('endSession deletes the server-side row so the cookie stops working', async () => {
    const { store, token } = await setup();
    await endSession(store, token);
    expect(await resolveSession(store, token, T0)).toBeNull();
  });

  it('deleteAllSessions revokes every session of the user only', async () => {
    const { store, user, token } = await setup();
    const second = await issueSession(store, user.id, null, T0);
    const other = await store.createUser({ email: 'o@b.co', name: null, passwordHash: 'x' });
    const otherSession = await issueSession(store, other.id, null, T0);
    expect(await store.deleteAllSessions(user.id)).toBe(2);
    expect(await resolveSession(store, token, T0)).toBeNull();
    expect(await resolveSession(store, second.token, T0)).toBeNull();
    expect(await resolveSession(store, otherSession.token, T0)).not.toBeNull();
  });

  it('endSession with a malformed token is a no-op', async () => {
    const { store } = await setup();
    await endSession(store, 'nonsense');
    await endSession(store, undefined);
    expect(store.sessions.size).toBe(1);
  });
});

describe('cookies', () => {
  it('uses the __Host- prefix only in production', () => {
    expect(sessionCookieName(true)).toBe('__Host-aw_session');
    expect(sessionCookieName(false)).toBe('aw_session');
  });
  it('parses cookies and ignores malformed ones instead of throwing', () => {
    expect(parseCookies('a=1; b=%E0%A4%A; c=hello%20world; =x; junk')).toEqual({ a: '1', c: 'hello world' });
    expect(parseCookies(undefined)).toEqual({});
    expect(parseCookies('a=1; a=2')).toEqual({ a: '1' });
  });
});
