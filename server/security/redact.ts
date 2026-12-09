// Secret detection and redaction. One implementation serves three audiences:
//   findSecret(s)      - the rule engine (what to report)
//   redactSecrets      - UI and snapshots (keeps the first and last 4 characters of a long secret so a human can recognise it)
//   redactForLlm       - everything sent to a model: never reveals a single character of a secret
//   redactDeep         - objects that are persisted or logged
import { entropy, maskSecret } from '../engine/text';

export { maskSecret };

/* ---------------- formats ---------------- */

interface KnownFormat {
  kind: string;
  re: RegExp;
}

// Order matters: the more specific prefixes come before the generic OpenAI `sk-`.
const KNOWN_FORMATS: KnownFormat[] = [
  { kind: 'Anthropic API key', re: /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: 'OpenRouter API key', re: /(?<![A-Za-z0-9_-])sk-or-v1-[A-Za-z0-9]{20,}/g },
  { kind: 'OpenAI API key', re: /(?<![A-Za-z0-9_-])sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g },
  { kind: 'AWS access key', re: /(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Z0-9])/g },
  { kind: 'GitHub token', re: /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g },
  { kind: 'Slack token', re: /(?<![A-Za-z0-9])xox[abpr]-[A-Za-z0-9-]{10,}/g },
  { kind: 'Stripe live key', re: /(?<![A-Za-z0-9_])(?:sk|rk)_live_[A-Za-z0-9]{16,}/g },
  { kind: 'Stripe webhook secret', re: /(?<![A-Za-z0-9_])whsec_[A-Za-z0-9]{24,}/g },
  { kind: 'Google API key', re: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}/g },
];

// Matches the credential word anywhere in the name: apiKey, MAIL_API_KEY, mailApiKey, clientSecret, AUTH_TOKEN
const GENERIC_SECRET =
  /\w*?(?:api[_-]?key|secret|token|passwd|password|auth[_-]?key|access[_-]?key)\w*["']?\s*[:=]\s*["']([^"'\s]{16,})["']/dgi;
const ENV_STYLE_SECRET =
  /(?<![\w])[A-Z][A-Z0-9_]*(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|ACCESS_?KEY|AUTH_?KEY)[A-Z0-9_]*=([^\s"'`$<{][^\s"'`]{15,})/g;
const PLACEHOLDER =
  /^(?:x{4,}|your[-_ ]|<|\$\{|\{\{|%\(|\*+|\.\.\.|(?:test|dummy|fake|example|sample|placeholder|changeme|change-me|replace|redacted|todo)(?:[-_ .]|$))/i;
const FAKE_MARKERS = /x{6,}|\*{4,}|\.{3}|0{10,}|example|your[-_]?(?:api|key|secret|token)|placeholder|dummy|fake|changeme|redacted/i;
const ENV_LOOKUP = /process\.env|os\.environ|getenv|import\.meta\.env|\bConfig\.|settings\./;

function classes(s: string): number {
  return [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(r => r.test(s)).length;
}

/** True when a value assigned to a secret-looking name plausibly is a real secret (not a placeholder, word list or constant name). */
function plausibleSecretValue(v: string): boolean {
  if (PLACEHOLDER.test(v) || FAKE_MARKERS.test(v)) return false;
  if (/\$\{|\{\{|<[A-Za-z_]|%\(|%s/.test(v)) return false;
  if (/^https?:\/\//i.test(v)) return false;
  if (/^[A-Za-z]+$/.test(v) || /^[a-z]+(?:[_.-][a-z]+)+$/.test(v) || /^[A-Z]+(?:_[A-Z]+)+$/.test(v)) return false;
  return entropy(v) >= 3.5 && classes(v) >= 2;
}

/** After an explicit Bearer/Basic scheme the word-list heuristics do not apply: only placeholders and templates are skipped. */
function plausibleBearer(v: string): boolean {
  return !PLACEHOLDER.test(v) && !FAKE_MARKERS.test(v) && !/\$\{|\{\{|<[A-Za-z_]|%s/.test(v) && entropy(v) >= 3;
}

function plausibleKnown(v: string): boolean {
  return !FAKE_MARKERS.test(v) && entropy(v) >= 2.8;
}

export interface SecretMatch {
  value: string;
  kind: string;
  /** True for a recognised provider format; false for a high-entropy value assigned to a credential-like name. */
  known: boolean;
  index: number;
}

/** Every secret on one line, in order of position. */
export function findSecrets(line: string): SecretMatch[] {
  const out: SecretMatch[] = [];
  const overlaps = (a: number, b: number): boolean => out.some(o => a < o.index + o.value.length && o.index < b);
  for (const { kind, re } of KNOWN_FORMATS) {
    for (const m of line.matchAll(re)) {
      if (!plausibleKnown(m[0]) || overlaps(m.index, m.index + m[0].length)) continue;
      out.push({ value: m[0], kind, known: true, index: m.index });
    }
  }
  if (!ENV_LOOKUP.test(line)) {
    for (const m of line.matchAll(GENERIC_SECRET)) {
      const v = m[1];
      const at = m.indices?.[1]?.[0] ?? m.index + m[0].indexOf(v);
      if (!plausibleSecretValue(v) || overlaps(at, at + v.length)) continue;
      out.push({ value: v, kind: 'secret', known: false, index: at });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

export function findSecret(line: string): { value: string; kind: string; known: boolean } | null {
  const s = findSecrets(line)[0];
  return s ? { value: s.value, kind: s.kind, known: s.known } : null;
}

/* ---------------- text redaction ---------------- */

type Mode = 'mask' | 'full';

const PEM =
  /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY(?: BLOCK)?-----((?:[A-Za-z0-9+/=\s:,.-]|\\[nr])+?)(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|(?!(?:[A-Za-z0-9+/=\s:,.-]|\\[nr]))|$)/g;
const CONN_STRING = /\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^\s:/@'"`]+):([^\s@'"`/]+)@/gi;
const BEARER = /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=-]{16,})/gi;
const JWT = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;

function lineAround(text: string, index: number): string {
  const a = text.lastIndexOf('\n', index - 1) + 1;
  const b = text.indexOf('\n', index);
  return text.slice(a, b < 0 ? text.length : b);
}

function redactText(text: string, mode: Mode): string {
  if (!text) return text;
  const hide = (value: string, kind: string): string => (mode === 'mask' ? maskSecret(value) : `[REDACTED ${kind}]`);
  let out = text;

  out = out.replace(PEM, (match, _label: string, body: string) => {
    if (!/[A-Za-z0-9+/=]{20,}/.test(body)) return match; // prose or a regex mentioning the header, not a key (real lines are 64+ base64 characters)
    return '[REDACTED PRIVATE KEY]' + '\n'.repeat(match.split('\n').length - 1);
  });

  out = out.replace(CONN_STRING, (match, scheme: string, user: string, pass: string) => {
    if (/^(\$\{|<|\{|%|x+$|\*+|password$|pass$|pwd$)/i.test(pass)) return match;
    return mode === 'mask' ? `${scheme}${user}:${maskSecret(pass)}@` : `${scheme}[REDACTED]:[REDACTED]@`;
  });

  out = out.replace(JWT, m => hide(m, 'JWT'));

  out = out.replace(BEARER, (match, scheme: string, space: string, token: string) =>
    plausibleBearer(token) ? `${scheme}${space}${hide(token, 'token')}` : match,
  );

  for (const { kind, re } of KNOWN_FORMATS) out = out.replace(re, m => hide(m, kind));

  out = out.replace(GENERIC_SECRET, (match, value: string, ...rest: unknown[]) => {
    const offset = rest.find((r): r is number => typeof r === 'number') ?? 0;
    if (!plausibleSecretValue(value) || ENV_LOOKUP.test(lineAround(out, offset))) return match;
    return match.replace(value, hide(value, 'secret'));
  });
  out = out.replace(ENV_STYLE_SECRET, (match, value: string) =>
    plausibleSecretValue(value) ? match.replace(value, hide(value, 'secret')) : match,
  );
  return out;
}

/** Masks every detected secret, keeping the first and last 4 characters of long ones. For the UI and stored snapshots. */
export function redactSecrets(text: string): string {
  return redactText(text, 'mask');
}

/**
 * Everything that may reach a model: provider keys, generic credentials, PEM private keys, connection-string passwords,
 * bearer tokens and JWTs, each replaced by a tag without any of its characters. Line count is preserved so that line
 * numbers cited by the model still match the source.
 */
export function redactForLlm(text: string): string {
  return redactText(text, 'full');
}

/* ---------------- names and objects ---------------- */

const NOT_A_SECRET_TOKEN = new Set([
  'count',
  'counts',
  'limit',
  'max',
  'min',
  'usage',
  'input',
  'output',
  'prompt',
  'total',
  'budget',
  'num',
  'estimated',
  'cost',
  'size',
  'length',
  'per',
  'avg',
  'cached',
  'completion',
  'reasoning',
]);

function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** True when an identifier or object key names a credential: password, secret, apiKey, authorization, cookie, accessToken ... */
export function isSensitiveName(name: string): boolean {
  const w = words(name);
  if (
    w.some(x =>
      [
        'password',
        'passwd',
        'pwd',
        'passphrase',
        'secret',
        'secrets',
        'authorization',
        'cookie',
        'cookies',
        'credential',
        'credentials',
        'apikey',
      ].includes(x),
    )
  )
    return true;
  for (let i = 0; i + 1 < w.length; i++) {
    if ((w[i] === 'api' || w[i] === 'private' || w[i] === 'access' || w[i] === 'auth' || w[i] === 'secret') && w[i + 1] === 'key')
      return true;
  }
  return w.includes('token') && !w.some(x => NOT_A_SECRET_TOKEN.has(x));
}

const MAX_DEPTH = 24;

/**
 * Deep copy with secrets removed: strings go through redactForLlm and string values under credential-like keys become
 * "[REDACTED]". Handles cycles, Errors, Maps and Sets. For objects that are persisted or logged.
 */
export function redactDeep<T>(value: T): T {
  return walk(value, 0, new WeakSet<object>()) as T;
}

function walk(v: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof v === 'string') return redactForLlm(v);
  if (v === null || typeof v !== 'object') return v;
  if (depth > MAX_DEPTH) return '[Truncated]';
  if (seen.has(v)) return '[Circular]';
  seen.add(v);
  try {
    if (v instanceof Date) return v;
    if (ArrayBuffer.isView(v)) return `[Binary ${v.byteLength} bytes]`;
    if (v instanceof Error) return { name: v.name, message: redactForLlm(v.message), stack: v.stack ? redactForLlm(v.stack) : undefined };
    if (Array.isArray(v)) return v.map(x => walk(x, depth + 1, seen));
    if (v instanceof Map) return [...v].map(([k, x]) => [walk(k, depth + 1, seen), walk(x, depth + 1, seen)]);
    if (v instanceof Set) return [...v].map(x => walk(x, depth + 1, seen));
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      out[k] = typeof x === 'string' && x.length > 0 && isSensitiveName(k) ? '[REDACTED]' : walk(x, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(v);
  }
}
