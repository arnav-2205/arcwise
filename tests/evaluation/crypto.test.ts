import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canStoreSecrets, seal, unseal } from '../../server/engine/gate/crypto';

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
let saved: string | undefined;

beforeEach(() => {
  saved = process.env.ARCWISE_ENCRYPTION_KEY;
  process.env.ARCWISE_ENCRYPTION_KEY = KEY_A;
});
afterEach(() => {
  if (saved === undefined) delete process.env.ARCWISE_ENCRYPTION_KEY;
  else process.env.ARCWISE_ENCRYPTION_KEY = saved;
});

/** Flips one bit in a base64 string's decoded bytes. */
function flip(b64: string): string {
  const buf = Buffer.from(b64, 'base64');
  buf[0] ^= 1;
  return buf.toString('base64');
}

describe('envelope encryption', () => {
  it('round-trips and never stores the plaintext', () => {
    const s = seal('sk-test-secret');
    expect(JSON.stringify(s)).not.toContain('sk-test-secret');
    expect(unseal(s)).toBe('sk-test-secret');
  });
  it('uses a fresh data key and IV each time', () => {
    const a = seal('same');
    const b = seal('same');
    expect(a.ct).not.toBe(b.ct);
    expect(a.wrapped).not.toBe(b.wrapped);
  });
  it('detects tampering with the ciphertext, the tag, the IV and the wrapped data key (GCM authentication)', () => {
    const s = seal('sk-test-secret');
    expect(() => unseal({ ...s, ct: flip(s.ct) })).toThrow();
    expect(() => unseal({ ...s, tag: flip(s.tag) })).toThrow();
    expect(() => unseal({ ...s, iv: flip(s.iv) })).toThrow();
    expect(() => unseal({ ...s, wrapped: flip(s.wrapped) })).toThrow();
  });
  it('cannot be opened with a different master key', () => {
    const s = seal('sk-test-secret');
    process.env.ARCWISE_ENCRYPTION_KEY = KEY_B;
    expect(() => unseal(s)).toThrow();
  });
  it('refuses to seal or unseal without a master key, and rejects a wrong-sized key', () => {
    const s = seal('x');
    delete process.env.ARCWISE_ENCRYPTION_KEY;
    expect(canStoreSecrets()).toBe(false);
    expect(() => seal('x')).toThrow(/ARCWISE_ENCRYPTION_KEY/);
    expect(() => unseal(s)).toThrow(/not set/);
    process.env.ARCWISE_ENCRYPTION_KEY = 'abcd';
    expect(() => seal('x')).toThrow(/32 bytes/);
  });
});
