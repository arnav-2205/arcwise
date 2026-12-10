/**
 * Password hashing and policy (audit S-11).
 *
 * Hash format (self-describing, so the cost can be raised later without a migration):
 *     scrypt$<N>$<r>$<p>$<salt base64>$<hash base64>
 * Verification always uses the parameters STORED in the hash. `needsRehash` reports hashes made with weaker
 * parameters than the current target so the caller can upgrade them after a successful login.
 */
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

export interface ScryptParams {
  N: number;
  r: number;
  p: number;
}

/** OWASP-aligned target: N=2^15, r=8, p=1 (about 32 MiB and ~50-100 ms per hash). */
export const CURRENT_PARAMS: Readonly<ScryptParams> = { N: 1 << 15, r: 8, p: 1 };
const SALT_BYTES = 16;
const KEY_BYTES = 64;
// Refuse parameters from a tampered/corrupt record that would let one login allocate gigabytes.
const MAX_N = 1 << 20;
const MAX_R = 32;
const MAX_P = 16;

export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;

function derive(password: string, salt: Buffer, params: ScryptParams, keyLen: number): Promise<Buffer> {
  // scrypt needs 128 * N * r bytes (plus p-dependent overhead); the 32 MiB default is exactly too small for N=2^15.
  const maxmem = 128 * params.N * params.r * 2 + 128 * params.r * params.p * 2 + 1024 * 1024;
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, keyLen, { ...params, maxmem }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export async function hashPassword(password: string, params: ScryptParams = CURRENT_PARAMS): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await derive(password, salt, params, KEY_BYTES);
  return `scrypt$${params.N}$${params.r}$${params.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

interface Parsed extends ScryptParams {
  salt: Buffer;
  hash: Buffer;
}

export function parseHash(stored: string): Parsed | null {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const [N, r, p] = [parts[1], parts[2], parts[3]].map(x => (/^\d{1,8}$/.test(x) ? Number(x) : NaN));
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return null;
  if (N < 2 || (N & (N - 1)) !== 0 || N > MAX_N || r < 1 || r > MAX_R || p < 1 || p > MAX_P) return null;
  const salt = Buffer.from(parts[4], 'base64');
  const hash = Buffer.from(parts[5], 'base64');
  if (salt.length < 8 || hash.length < 16 || hash.length > 128) return null;
  return { N, r, p, salt, hash };
}

/** True when the stored hash was made with weaker parameters than CURRENT_PARAMS (or cannot be parsed). */
export function needsRehash(stored: string, target: ScryptParams = CURRENT_PARAMS): boolean {
  const parsed = parseHash(stored);
  if (!parsed) return true;
  return parsed.N < target.N || parsed.r < target.r || parsed.p < target.p || parsed.hash.length < KEY_BYTES;
}

let dummy: Promise<string> | null = null;
const dummyHash = (): Promise<string> => (dummy ??= hashPassword(randomBytes(16).toString('hex')));

/**
 * Constant-time verification. When `stored` is null/undefined/corrupt (unknown account, GitHub-only account) a
 * full scrypt run is still performed against a throwaway hash so response time does not reveal which emails exist.
 */
export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const parsed = stored ? parseHash(stored) : null;
  if (!parsed) {
    const d = parseHash(await dummyHash());
    if (d) await derive(password, d.salt, d, d.hash.length);
    return false;
  }
  const got = await derive(password, parsed.salt, parsed, parsed.hash.length);
  return got.length === parsed.hash.length && timingSafeEqual(got, parsed.hash);
}

// A deliberately small list: the most common choices that satisfy the length rule. Not a substitute for a breach corpus.
const COMMON = new Set(
  [
    '12345678',
    '123456789',
    '1234567890',
    '0123456789',
    '11111111',
    '00000000',
    '12341234',
    '87654321',
    '1q2w3e4r',
    '1q2w3e4r5t',
    'qwertyui',
    'qwerty123',
    'qwertyuiop',
    'qwerty12',
    'asdfghjk',
    'asdfghjkl',
    'zxcvbnm1',
    'password',
    'password1',
    'password12',
    'password123',
    'password1234',
    'passw0rd',
    'p@ssw0rd',
    'p@ssword',
    'pa$$word',
    'letmein1',
    'letmein123',
    'welcome1',
    'welcome123',
    'iloveyou',
    'iloveyou1',
    'admin123',
    'administrator',
    'abc12345',
    'abcd1234',
    'abcdefgh',
    'monkey123',
    'dragon123',
    'football',
    'baseball',
    'superman',
    'trustno1',
    'changeme',
    'changeme1',
    'sunshine',
    'princess',
    'master123',
    'login123',
    'arcwise1',
    'arcwise123',
    'qazwsxedc',
    'starwars',
    'whatever',
    'computer',
    'internet',
    'michael1',
    'charlie1',
    'shadow12',
    'freedom1',
    'hello123',
    'secret123',
  ].map(p => p.toLowerCase()),
);

/** Returns a user-facing problem description, or null when the password is acceptable. */
export function validatePassword(password: unknown): string | null {
  if (typeof password !== 'string') return 'Enter a password.';
  if (password.length < PASSWORD_MIN) return `Use a password of at least ${PASSWORD_MIN} characters.`;
  if (password.length > PASSWORD_MAX) return `Use a password of at most ${PASSWORD_MAX} characters.`;
  if (COMMON.has(password.toLowerCase())) return 'That password is too common. Choose a different one.';
  if (/^(.)\1+$/.test(password)) return 'That password is too easy to guess. Choose a different one.';
  return null;
}
