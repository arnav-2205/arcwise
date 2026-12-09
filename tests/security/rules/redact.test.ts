import { describe, expect, it } from 'vitest';
import { findSecret, findSecrets, isSensitiveName, redactDeep, redactForLlm, redactSecrets } from '../../../server/security/redact';

// Seeded generator: the test is deterministic and any failure can be reproduced.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const B64URL = ALNUM + '-_';
const HEX = '0123456789abcdef';
const UPPER_DIGIT = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function gen(rnd: () => number) {
  const pick = (alphabet: string, n: number): string =>
    Array.from({ length: n }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join('');
  const b64 = (n: number): string => pick(B64URL, n);
  // prefixes are assembled so that no key-shaped literal sits in this repository
  const P = (...parts: string[]): string => parts.join('');
  return {
    anthropic: () => P('sk-', 'ant-', 'api03-', b64(80)),
    openrouter: () => P('sk-', 'or-', 'v1-', pick(HEX, 64)),
    openai: () => P('sk-', pick(ALNUM, 48)),
    openaiProject: () => P('sk-', 'proj-', pick(B64URL, 60)),
    aws: () => P('AK', 'IA', pick(UPPER_DIGIT, 16)),
    githubClassic: () => P('gh', 'p_', pick(ALNUM, 36)),
    githubFineGrained: () => P('github', '_pat_', pick(ALNUM + '_', 82)),
    slack: () => P('xo', 'xb-', pick('0123456789', 11), '-', pick('0123456789', 11), '-', pick(ALNUM, 24)),
    stripe: () => P('sk_', 'live_', pick(ALNUM, 24)),
    google: () => P('AI', 'za', pick(B64URL, 35)),
    jwt: () => {
      const enc = (s: string): string => Buffer.from(s).toString('base64url');
      return `${enc('{"alg":"HS256","typ":"JWT"}')}.${enc(`{"sub":"${pick(ALNUM, 12)}","iat":${Math.floor(rnd() * 1e9)}}`)}.${b64(43)}`;
    },
    bearer: () => `Bearer ${pick(ALNUM + '._-', 40)}`,
    generic: () => `apiKey = "${pick(ALNUM, 31)}${Math.floor(rnd() * 10)}"`,
    pem: () =>
      `-----BEGIN PRIVATE KEY-----\n${pick(ALNUM + '+/', 64)}\n${pick(ALNUM + '+/', 64)}\n${pick(ALNUM + '+/=', 28)}\n-----END PRIVATE KEY-----`,
    connection: () => `postgres://svc_user:${pick(ALNUM, 24)}@db.internal:5432/app`,
  };
}

/** The part of each generated sample that must never survive redaction. */
function secretPart(kind: string, sample: string): string[] {
  if (kind === 'bearer') return [sample.replace('Bearer ', '')];
  if (kind === 'generic') return [/"([^"]+)"/.exec(sample)![1]];
  if (kind === 'pem') return sample.split('\n').slice(1, -1);
  if (kind === 'connection') return [/:\/\/[^:]+:([^@]+)@/.exec(sample)![1]];
  return [sample];
}

const CONTEXTS: ((s: string) => string)[] = [
  s => `const x = "${s}";`,
  s => `Authorization: ${s}`,
  s => `{"value": "${s}", "other": 1}`,
  s => `before\n  ${s}\nafter`,
  s => `see ${s}, then continue`,
];

describe('redaction property test (seeded)', () => {
  const N = 200;
  const g = gen(mulberry32(20260101));
  for (const kind of Object.keys(g) as (keyof typeof g)[]) {
    it(`${kind}: no generated secret survives redactForLlm or redactSecrets (${N} samples x ${CONTEXTS.length} contexts)`, () => {
      for (let i = 0; i < N; i++) {
        const sample = g[kind]();
        for (const ctx of CONTEXTS) {
          const text = ctx(sample);
          // a PEM body spans lines, so it only makes sense on its own lines
          if (kind === 'pem' && !/\n/.test(ctx('x'))) continue;
          for (const out of [redactForLlm(text), redactSecrets(text)]) {
            for (const part of secretPart(kind, sample)) {
              expect(out.includes(part), `${kind} #${i} leaked in ${JSON.stringify(text.slice(0, 60))}`).toBe(false);
            }
          }
        }
      }
    });
  }

  it('redactForLlm never reveals even a prefix or suffix of a provider key', () => {
    const k = gen(mulberry32(7)).anthropic();
    const out = redactForLlm(`key=${k}`);
    expect(out).not.toContain(k.slice(0, 16));
    expect(out).not.toContain(k.slice(-8));
  });

  it('redactSecrets keeps only the first and last four characters of a long secret', () => {
    const k = gen(mulberry32(8)).openai();
    const out = redactSecrets(`x = "${k}"`);
    expect(out).toContain(k.slice(0, 4));
    expect(out).toContain(k.slice(-4));
    expect(out).not.toContain(k.slice(4, -4));
  });

  it('preserves the number of lines so line numbers cited by a model stay valid', () => {
    const g2 = gen(mulberry32(9));
    const text = `line1\n${g2.pem()}\nline6 ${g2.jwt()}\n${g2.connection()}\nlast`;
    expect(redactForLlm(text).split('\n').length).toBe(text.split('\n').length);
    expect(redactSecrets(text).split('\n').length).toBe(text.split('\n').length);
  });

  it('is idempotent', () => {
    const g2 = gen(mulberry32(10));
    const text = `${g2.anthropic()} and ${g2.bearer()} and ${g2.generic()}`;
    const once = redactForLlm(text);
    expect(redactForLlm(once)).toBe(once);
    const masked = redactSecrets(text);
    expect(redactSecrets(masked)).toBe(masked);
  });
});

describe('redaction does not damage ordinary code', () => {
  it('leaves placeholders, env lookups, templates and short values alone', () => {
    const code = [
      'const a = "sk-...";',
      'const apiKey = process.env.OPENAI_API_KEY;',
      'const header = `Bearer ${token}`;',
      'password = os.environ["DB_PASSWORD"]',
      'const url = "postgres://user:${DB_PASSWORD}@localhost/db";',
      'const pw = "short";',
      'const note = "-----BEGIN PRIVATE KEY----- is the header of a PEM file";',
    ].join('\n');
    expect(redactForLlm(code)).toBe(code);
    expect(redactSecrets(code)).toBe(code);
  });

  it('only the header mention of a PEM block is not swallowing the rest of the file', () => {
    const code = 'const re = /-----BEGIN [A-Z ]+PRIVATE KEY-----/;\nconst after = "keep me";\n';
    expect(redactForLlm(code)).toBe(code);
  });

  it('redacts a truncated PEM block (no END line) without touching text after it', () => {
    const g2 = gen(mulberry32(11));
    const body = g2.pem().split('\n').slice(0, 3).join('\n');
    const out = redactForLlm(`${body}\n}\nconst keep = 1;`);
    expect(out).toContain('const keep = 1;');
    expect(out).not.toContain(body.split('\n')[1]);
  });
});

describe('findSecret compatibility', () => {
  it('returns the first secret with its kind, and null for placeholders', () => {
    const k = gen(mulberry32(12)).openrouter();
    expect(findSecret(`const k = "${k}"`)?.kind).toBe('OpenRouter API key');
    expect(findSecret('const k = "sk-..."')).toBeNull();
    expect(findSecret('api_key = os.environ["OPENAI_API_KEY"]')).toBeNull();
  });
  it('finds every secret on a line, not only the first', () => {
    const g2 = gen(mulberry32(13));
    const a = g2.aws();
    const b = g2.githubClassic();
    const found = findSecrets(`pair("${a}", "${b}")`);
    expect(found.map(f => f.value)).toEqual([a, b]);
  });
  it('does not treat words or constant names as generic secrets', () => {
    expect(findSecret('const token = "authorization_pending";')).toBeNull();
    expect(findSecret('const secretName = "MY_SECRET_NAME_FOR_VAULT";')).toBeNull();
    expect(findSecret('const apiKey = "this is a sentence with spaces and more";')).toBeNull();
  });
});

describe('redactDeep', () => {
  it('redacts strings and credential-named keys, keeps everything else', () => {
    const k = gen(mulberry32(14)).anthropic();
    const input = {
      name: 'x',
      password: 'hunter2hunter2',
      nested: { note: `using ${k}`, tokenCount: 5, inputTokens: '120', accessToken: 'abc' },
      list: [`Bearer ${gen(mulberry32(15)).bearer().slice(7)}`],
    };
    const out = redactDeep(input);
    expect(out.password).toBe('[REDACTED]');
    expect(out.nested.accessToken).toBe('[REDACTED]');
    expect(out.nested.tokenCount).toBe(5);
    expect(out.nested.inputTokens).toBe('120');
    expect(JSON.stringify(out)).not.toContain(k);
    expect(out.name).toBe('x');
  });
  it('survives cycles, Errors and Maps without mutating the input', () => {
    const k = gen(mulberry32(16)).githubClassic();
    const a: { self?: unknown; err: Error; map: Map<string, string> } = { err: new Error(`failed with ${k}`), map: new Map([['k', k]]) };
    a.self = a;
    const out = redactDeep(a) as unknown as { self: string; err: { message: string }; map: [string, string][] };
    expect(out.self).toBe('[Circular]');
    expect(JSON.stringify(out)).not.toContain(k);
    expect(a.err.message).toContain(k);
  });
});

describe('isSensitiveName', () => {
  it('flags credential names and skips LLM token accounting', () => {
    for (const n of [
      'password',
      'userPassword',
      'API_KEY',
      'apiKey',
      'accessToken',
      'authorization',
      'Set-Cookie',
      'client_secret',
      'privateKey',
      'token',
    ])
      expect(isSensitiveName(n), n).toBe(true);
    for (const n of ['maxTokens', 'inputTokens', 'tokenCount', 'total_tokens', 'key', 'monkey', 'passenger', 'author', 'tokenizer'])
      expect(isSensitiveName(n), n).toBe(false);
  });
});
