import { describe, expect, it } from 'vitest';
import { AppError } from '../../../server/http/errors';
import { parseRefName, parseRepoUrl } from '../../../server/security/repoUrl';
import { parseGithubUrl } from '../../../server/engine/source';

const ACCEPT: [string, string, string][] = [
  ['https://github.com/octocat/hello-world', 'octocat', 'hello-world'],
  ['https://github.com/octocat/hello-world.git', 'octocat', 'hello-world'],
  ['https://github.com/octocat/hello-world/', 'octocat', 'hello-world'],
  ['https://github.com/octocat/hello-world.git/', 'octocat', 'hello-world'],
  ['https://github.com/a/b', 'a', 'b'],
  ['https://github.com/my-org/repo_name.js', 'my-org', 'repo_name.js'],
  ['https://github.com/o/.github', 'o', '.github'],
  ['https://github.com/o/a.b.c', 'o', 'a.b.c'],
];

const REJECT: [string, string][] = [
  ['http scheme', 'http://github.com/a/b'],
  ['git scheme', 'git://github.com/a/b'],
  ['ssh scheme', 'ssh://git@github.com/a/b'],
  ['scp-like', 'git@github.com:a/b.git'],
  ['file scheme', 'file:///etc/passwd'],
  ['ext transport', 'ext::sh -c touch% /tmp/pwned'],
  ['data scheme', 'data:text/plain,hello'],
  ['no scheme', 'github.com/a/b'],
  ['uppercase scheme', 'HTTPS://github.com/a/b'],
  ['suffix host', 'https://github.com.evil.com/a/b'],
  ['path host', 'https://evil.com/github.com/a/b'],
  ['other host', 'https://gitlab.com/a/b'],
  ['subdomain', 'https://www.github.com/a/b'],
  ['userinfo', 'https://user:pw@github.com/a/b'],
  ['userinfo trick', 'https://github.com@evil.com/a/b'],
  ['port', 'https://github.com:443/a/b'],
  ['port 8080', 'https://github.com:8080/a/b'],
  ['ipv4', 'https://140.82.112.3/a/b'],
  ['ipv6', 'https://[::1]/a/b'],
  ['decimal ip', 'https://2130706433/a/b'],
  ['trailing dot host', 'https://github.com./a/b'],
  ['uppercase host', 'https://GitHub.com/a/b'],
  ['cyrillic homoglyph', 'https://gіthub.com/a/b'],
  ['dotless i homoglyph', 'https://gıthub.com/a/b'],
  ['punycode host', 'https://xn--gthub-9ua.com/a/b'],
  ['encoded slash', 'https://github.com/a%2Fb/c'],
  ['encoded slash in repo', 'https://github.com/a/b%2Fc'],
  ['encoded dot', 'https://github.com/a/%2e%2e'],
  ['encoded dot dot', 'https://github.com/%2e%2e/b'],
  ['dotdot repo', 'https://github.com/a/..'],
  ['single dot repo', 'https://github.com/a/.'],
  ['dotdot segment', 'https://github.com/a/../b'],
  ['extra segment', 'https://github.com/a/b/c'],
  ['tree path', 'https://github.com/a/b/tree/main'],
  ['query', 'https://github.com/a/b?x=1'],
  ['fragment', 'https://github.com/a/b#readme'],
  ['newline', 'https://github.com/a/b\nhttps://evil.com'],
  ['trailing newline', 'https://github.com/a/b\n'],
  ['NUL', 'https://github.com/a/b\u0000.git'],
  ['tab', 'https://github.com/a/\tb'],
  ['carriage return', 'https://github.com/a/b\r'],
  ['space inside', 'https://github.com/a/b c'],
  ['leading space', ' https://github.com/a/b'],
  ['trailing space', 'https://github.com/a/b '],
  ['leading dash', '--upload-pack=touch /tmp/x'],
  ['leading dash url-ish', '-https://github.com/a/b'],
  ['empty', ''],
  ['missing repo', 'https://github.com/a'],
  ['missing owner', 'https://github.com//b'],
  ['owner leading hyphen', 'https://github.com/-a/b'],
  ['owner trailing hyphen', 'https://github.com/a-/b'],
  ['owner too long', `https://github.com/${'a'.repeat(40)}/b`],
  ['repo too long', `https://github.com/a/${'b'.repeat(101)}`],
  ['repo leading dash', 'https://github.com/a/-b'],
  ['repo is .git', 'https://github.com/a/.git'],
  ['overlong input', `https://github.com/a/${'b'.repeat(300)}`],
  ['backslash', 'https://github.com\\a\\b'],
  ['owner underscore', 'https://github.com/a_b/c'],
];

describe('parseRepoUrl', () => {
  it.each(ACCEPT)('accepts %s', (input, owner, repo) => {
    expect(parseRepoUrl(input)).toEqual({
      owner,
      repo,
      cloneUrl: `https://github.com/${owner}/${repo}.git`,
      canonical: `https://github.com/${owner}/${repo}`,
    });
  });

  it.each(REJECT)('rejects %s', (_name, input) => {
    let caught: unknown;
    try {
      parseRepoUrl(input);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe('VALIDATION_FAILED');
    expect((caught as AppError).status).toBe(400);
  });

  it('accepts the maximum-length owner and repo', () => {
    const owner = `a${'b'.repeat(37)}c`;
    expect(owner).toHaveLength(39);
    expect(parseRepoUrl(`https://github.com/${owner}/${'r'.repeat(100)}`).owner).toBe(owner);
  });

  it('rejects non-string input', () => {
    for (const v of [null, undefined, 42, {}, ['https://github.com/a/b']]) expect(() => parseRepoUrl(v)).toThrow(AppError);
  });
});

describe('parseGithubUrl (legacy wrapper)', () => {
  it('returns null instead of throwing and forgives only surrounding spaces', () => {
    expect(parseGithubUrl('file:///etc')).toBeNull();
    expect(parseGithubUrl('  https://github.com/a/b.git ')).toEqual({ owner: 'a', repo: 'b', url: 'https://github.com/a/b.git' });
    expect(parseGithubUrl('https://github.com/a/b\n--upload-pack=x')).toBeNull();
  });
});

describe('parseRefName', () => {
  it.each(['main', 'feature/login', 'release-1.2.3', 'v1.0', 'user/fix_bug+1', 'a.b/c.d', 'x'.repeat(200)])('accepts %s', ref => {
    expect(parseRefName(ref)).toBe(ref);
  });

  const BAD: [string, string][] = [
    ['empty', ''],
    ['leading dash', '-main'],
    ['option injection', '--upload-pack=evil'],
    ['leading slash', '/main'],
    ['trailing slash', 'main/'],
    ['double dot', 'a..b'],
    ['dotdot component', 'a/../b'],
    ['double slash', 'a//b'],
    ['reflog syntax', 'main@{1}'],
    ['lone @', '@'],
    ['lock suffix', 'main.lock'],
    ['lock component', 'a.lock/b'],
    ['trailing dot', 'main.'],
    ['dot component', 'a/.hidden'],
    ['leading dot', '.main'],
    ['space', 'a b'],
    ['tilde', 'a~1'],
    ['caret', 'a^'],
    ['colon', 'a:b'],
    ['question', 'a?'],
    ['star', 'a*'],
    ['bracket', 'a[0]'],
    ['backslash', 'a\\b'],
    ['newline', 'a\nb'],
    ['NUL', 'a\u0000b'],
    ['DEL', 'a\u007fb'],
    ['too long', 'x'.repeat(201)],
    ['unicode', 'bränch'],
  ];
  it.each(BAD)('rejects %s', (_n, ref) => {
    expect(() => parseRefName(ref)).toThrow(AppError);
  });
  it('rejects non-strings', () => {
    expect(() => parseRefName(undefined)).toThrow(AppError);
    expect(() => parseRefName(['main'])).toThrow(AppError);
  });
});
