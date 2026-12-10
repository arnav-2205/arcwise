import { describe, expect, it } from 'vitest';
import { CURRENT_PARAMS, hashPassword, needsRehash, parseHash, validatePassword, verifyPassword } from '../../../server/authn/password';

describe('password hashing', () => {
  it('produces a versioned, self-describing scrypt string with a random salt', async () => {
    const [a, b] = await Promise.all([hashPassword('correct horse battery'), hashPassword('correct horse battery')]);
    const parts = a.split('$');
    expect(parts.slice(0, 4)).toEqual(['scrypt', String(1 << 15), '8', '1']);
    expect(parts).toHaveLength(6);
    expect(a).not.toBe(b);
    expect(a).not.toContain('correct horse');
  });

  it('verifies the right password and rejects wrong ones', async () => {
    const h = await hashPassword('correct horse battery');
    expect(await verifyPassword('correct horse battery', h)).toBe(true);
    expect(await verifyPassword('correct horse batterz', h)).toBe(false);
    expect(await verifyPassword('', h)).toBe(false);
  });

  it('verifies with the STORED parameters, so older hashes keep working and are flagged for rehash', async () => {
    const old = await hashPassword('hunter2hunter2', { N: 1 << 12, r: 8, p: 1 });
    expect(old.startsWith('scrypt$4096$8$1$')).toBe(true);
    expect(await verifyPassword('hunter2hunter2', old)).toBe(true);
    expect(await verifyPassword('wrong-password', old)).toBe(false);
    expect(needsRehash(old)).toBe(true);
    expect(needsRehash(await hashPassword('x1x1x1x1x1'))).toBe(false);
  });

  it('flags a stronger hash as not needing a rehash and unparsable ones as needing one', async () => {
    expect(needsRehash('scrypt$65536$8$1$' + Buffer.alloc(16).toString('base64') + '$' + Buffer.alloc(64).toString('base64'))).toBe(false);
    expect(needsRehash('not-a-hash')).toBe(true);
    expect(CURRENT_PARAMS).toEqual({ N: 32768, r: 8, p: 1 });
  });

  it.each([
    ['empty', ''],
    ['legacy 3-part format', 'scrypt$c2FsdA==$aGFzaA=='],
    ['wrong algorithm', 'bcrypt$32768$8$1$c2FsdHNhbHRzYWx0$' + Buffer.alloc(64).toString('base64')],
    ['N not a power of two', 'scrypt$1000$8$1$c2FsdHNhbHRzYWx0$' + Buffer.alloc(64).toString('base64')],
    ['absurd N (memory bomb)', `scrypt$${2 ** 30}$8$1$c2FsdHNhbHRzYWx0$` + Buffer.alloc(64).toString('base64')],
    ['absurd r', 'scrypt$32768$9999$1$c2FsdHNhbHRzYWx0$' + Buffer.alloc(64).toString('base64')],
    ['negative p', 'scrypt$32768$8$-1$c2FsdHNhbHRzYWx0$' + Buffer.alloc(64).toString('base64')],
    ['tiny salt', 'scrypt$32768$8$1$AA==$' + Buffer.alloc(64).toString('base64')],
  ])('treats a corrupt stored hash (%s) as a failed login without throwing', async (_n, stored) => {
    expect(parseHash(stored)).toBeNull();
    expect(await verifyPassword('anything-at-all', stored)).toBe(false);
  });

  it('runs a full scrypt for unknown accounts so timing does not reveal which emails exist', async () => {
    const h = await hashPassword('correct horse battery');
    await verifyPassword('warm-up-warm-up', null); // pays the one-off cost of building the dummy hash
    const t0 = performance.now();
    await verifyPassword('correct horse battery', h);
    const known = performance.now() - t0;
    const t1 = performance.now();
    expect(await verifyPassword('correct horse battery', null)).toBe(false);
    const unknown = performance.now() - t1;
    expect(unknown).toBeGreaterThan(known * 0.3);
    expect(unknown).toBeGreaterThan(5); // a skipped hash would return in well under a millisecond
  });

  it('returns false for a null and undefined stored hash even if the password is "correct" for nothing', async () => {
    expect(await verifyPassword('x', undefined)).toBe(false);
    expect(await verifyPassword('x', null)).toBe(false);
  });
});

describe('validatePassword', () => {
  it('accepts 8 to 128 characters', () => {
    expect(validatePassword('a8chars!')).toBeNull();
    expect(validatePassword('x'.repeat(7) + 'y')).toBeNull();
    expect(validatePassword('Zq9'.repeat(42) + 'ab')).toBeNull(); // 128
  });
  it('rejects too short, too long and non-strings', () => {
    expect(validatePassword('1234567')).toMatch(/at least 8/);
    expect(validatePassword('Zq9'.repeat(43))).toMatch(/at most 128/);
    expect(validatePassword(undefined)).toMatch(/Enter a password/);
    expect(validatePassword(12345678)).toMatch(/Enter a password/);
  });
  it.each(['password', 'Password123', '12345678', 'QWERTYUIOP', 'iloveyou', 'aaaaaaaaaa'])('rejects the common/trivial password %s', pw => {
    expect(validatePassword(pw)).not.toBeNull();
  });
});
