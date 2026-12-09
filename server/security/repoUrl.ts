/**
 * Strict parsing of user-supplied repository URLs and git ref names. Everything here is a whitelist: anything that
 * is not exactly `https://github.com/<owner>/<repo>[.git][/]` is rejected, so no scheme, host, port, userinfo,
 * encoding, query or option-injection trick can reach `git clone`.
 */
import { badRequest } from '../http/errors';

export interface ParsedRepoUrl {
  owner: string;
  repo: string;
  /** What is passed to git (after `--`). */
  cloneUrl: string;
  /** Stable identity for storage and display: no `.git`, no trailing slash. */
  canonical: string;
}

const MAX_URL_LENGTH = 200;
// GitHub login rules: 1..39 chars, alphanumerics and hyphens, not starting or ending with a hyphen.
const OWNER = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?';
// Repository names: 1..100 chars of [A-Za-z0-9._-]. Checked further below for ".", ".." and a leading "-".
const REPO = '[A-Za-z0-9._-]{1,100}?';
// The regex is case-sensitive on purpose: `HTTPS://GitHub.com` and `github.com.` are rejected, not normalised.
const URL_RE = new RegExp(`^https://github\\.com/(${OWNER})/(${REPO})(?:\\.git)?/?$`);
// eslint-disable-next-line no-control-regex -- control characters must be detected, not matched literally.
const CONTROL_OR_SPACE = /[\u0000- \u007f]/;

export function parseRepoUrl(input: unknown): ParsedRepoUrl {
  const fail = (why: string) => badRequest('Enter a GitHub URL like https://github.com/owner/repo', { reason: why });
  if (typeof input !== 'string' || input.length === 0) throw fail('empty');
  if (input.length > MAX_URL_LENGTH) throw fail('too long');
  if (CONTROL_OR_SPACE.test(input)) throw fail('control characters or whitespace');
  if (input.startsWith('-')) throw fail('leading dash');
  const m = URL_RE.exec(input);
  if (!m) throw fail('not an https://github.com/<owner>/<repo> URL');
  const owner = m[1];
  const repo = m[2];
  if (repo === '.' || repo === '..' || repo === '.git' || repo.startsWith('-')) throw fail('invalid repository name');
  return { owner, repo, cloneUrl: `https://github.com/${owner}/${repo}.git`, canonical: `https://github.com/${owner}/${repo}` };
}

const MAX_REF_LENGTH = 200;
// Conservative subset of what git allows. Excludes space ~ ^ : ? * [ \ and every control character by construction.
const REF_CHARS = /^[A-Za-z0-9._/+-]+$/;

/** Validates a branch (or tag) name using git's check-ref-format rules, rejecting a leading '-' (option injection). */
export function parseRefName(input: unknown): string {
  const fail = (why: string) => badRequest('That branch name has characters Arcwise does not accept.', { reason: why });
  if (typeof input !== 'string' || input.length === 0) throw fail('empty');
  if (input.length > MAX_REF_LENGTH) throw fail('too long');
  if (!REF_CHARS.test(input)) throw fail('illegal character');
  if (input.startsWith('-')) throw fail('leading dash');
  if (input.startsWith('/') || input.endsWith('/')) throw fail('leading or trailing slash');
  if (input.endsWith('.')) throw fail('trailing dot');
  if (input.includes('..')) throw fail('double dot');
  if (input.includes('//')) throw fail('double slash');
  if (input === '@') throw fail('reserved name');
  for (const part of input.split('/')) {
    if (part.startsWith('.')) throw fail('component starts with a dot');
    if (part.endsWith('.lock')) throw fail('component ends with .lock');
  }
  return input;
}
