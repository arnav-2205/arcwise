import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { listBranches, loadGithub, walkRepo } from '../../../server/engine/source';
import type { SourceTestHooks } from '../../../server/engine/source';
import { AppError } from '../../../server/http/errors';
import {
  buildCloneArgs,
  buildGitEnv,
  cleanupTrackedTempDirsSync,
  createTempDir,
  NULL_DEVICE,
  measureDir,
  removeTempDir,
  trackedTempDirs,
} from '../../../server/security/gitFetch';

const URL_OK = 'https://github.com/octocat/hello-world';
const LIMITS = { maxFiles: 1000, maxMb: 50 };

/* ------------------------------------------------------------ helpers */

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

let sandbox: string;
let bareUrl: string;
let symlinkBareUrl: string;

async function makeBare(name: string, populate: (work: string) => Promise<void>, afterAdd?: (work: string) => void): Promise<string> {
  const work = path.join(sandbox, `${name}-work`);
  const bare = path.join(sandbox, `${name}.git`);
  await mkdir(work, { recursive: true });
  git(work, 'init', '-q', '-b', 'main');
  await populate(work);
  git(work, 'add', '-A');
  afterAdd?.(work);
  git(work, 'commit', '-q', '-m', 'init');
  git(work, 'branch', 'dev');
  git(sandbox, 'clone', '-q', '--bare', work, bare);
  return pathToFileURL(bare).href;
}

beforeAll(async () => {
  sandbox = await mkdtemp(path.join(tmpdir(), 'arcwise-srctest-'));
  bareUrl = await makeBare('plain', async work => {
    await mkdir(path.join(work, 'src'), { recursive: true });
    await mkdir(path.join(work, 'prompts'), { recursive: true });
    await writeFile(path.join(work, 'src', 'a.ts'), 'export const a = 1;\n');
    await writeFile(path.join(work, 'src', 'b.py'), 'print(1)\n');
    await writeFile(path.join(work, 'prompts', 'system.md'), 'You are helpful.');
    await writeFile(path.join(work, 'package.json'), '{"name":"x"}');
  });
  // A repository that commits a symlink (mode 120000) pointing at an absolute host path. Built with plumbing so
  // it works on Windows, where creating a real symlink in the worktree needs privileges.
  symlinkBareUrl = await makeBare(
    'symlink',
    async work => {
      await mkdir(path.join(work, 'prompts'), { recursive: true });
      await writeFile(path.join(work, 'a.ts'), 'export {};\n');
    },
    work => {
      const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: work, input: '/etc/passwd', encoding: 'utf8' }).trim();
      git(work, 'update-index', '--add', '--cacheinfo', `120000,${blob},prompts/evil.md`);
    },
  );
});
afterAll(async () => {
  await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const hooks = (url: string): SourceTestHooks => ({ resolveUrl: () => url });
const opened: { cleanup(): Promise<void> }[] = [];
afterEach(async () => {
  for (const s of opened.splice(0)) await s.cleanup();
});

/** A stand-in for the git executable: node runs `script`, which receives the real git arguments in process.argv. */
const fakeGit = (script: string): SourceTestHooks => ({
  resolveUrl: u => u,
  gitCommand: { file: process.execPath, prefixArgs: ['-e', script, '--'] },
});

async function failure(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(AppError);
    return e as AppError;
  }
  throw new Error('expected the promise to reject');
}

/* ------------------------------------------------------------ real clone */

describe('loadGithub with a real local git repository', () => {
  it('clones, walks, classifies files and removes the temp directory on cleanup', async () => {
    const before = trackedTempDirs();
    const src = await loadGithub(URL_OK, undefined, LIMITS, { testHooks: hooks(bareUrl) });
    const container = path.dirname(src.root);
    expect(src.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(src.branch).toBe('main');
    expect(src.files.map(f => f.path)).toEqual(['src/a.ts', 'src/b.py']);
    expect(src.manifests.map(m => m.path)).toEqual(['package.json']);
    expect(await src.readText('prompts/system.md')).toBe('You are helpful.');
    expect(existsSync(src.root)).toBe(true);
    expect(trackedTempDirs()).toContain(container);
    await src.cleanup();
    expect(existsSync(container)).toBe(false);
    expect(trackedTempDirs()).toEqual(before);
  });

  it('checks out a requested branch', async () => {
    const src = await loadGithub(URL_OK, 'dev', LIMITS, { testHooks: hooks(bareUrl) });
    opened.push(src);
    expect(src.branch).toBe('dev');
  });

  it('removes the temp directory when the branch does not exist', async () => {
    const before = trackedTempDirs();
    const err = await failure(loadGithub(URL_OK, 'no-such-branch', LIMITS, { testHooks: hooks(bareUrl) }));
    expect(err.message).toMatch(/does not exist/);
    expect(trackedTempDirs()).toEqual(before);
  });

  it('removes the temp directory when the post-clone walk fails the file limit', async () => {
    const before = trackedTempDirs();
    const err = await failure(loadGithub(URL_OK, undefined, { maxFiles: 1, maxMb: 50 }, { testHooks: hooks(bareUrl) }));
    expect(err.status).toBe(422);
    expect(err.message).toMatch(/more than 1 files/);
    expect(trackedTempDirs()).toEqual(before);
  });

  it('S-1 end to end: a committed symlink is checked out as inert text and its target is never read', async () => {
    const src = await loadGithub(URL_OK, undefined, LIMITS, { testHooks: hooks(symlinkBareUrl) });
    opened.push(src);
    // core.symlinks=false makes git write the link target as a plain file; readText returns that text, not /etc/passwd's content.
    expect(await src.readText('prompts/evil.md')).toBe('/etc/passwd');
  });
});

describe('loadGithub rejects what a request could try to smuggle in', () => {
  it.each([
    ['file URL', 'file:///etc/passwd'],
    ['local path', '/etc/passwd'],
    ['ext transport', 'ext::sh -c id'],
    ['other host', 'https://evil.com/a/b'],
    ['option injection', '--upload-pack=touch x'],
  ])('rejects %s before any process starts', async (_n, url) => {
    const before = trackedTempDirs();
    const err = await failure(loadGithub(url, undefined, LIMITS));
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(trackedTempDirs()).toEqual(before);
  });

  it.each(['--upload-pack=x', '-b', 'a..b', 'x.lock', 'a b'])('rejects branch %s', async branch => {
    const err = await failure(loadGithub(URL_OK, branch, LIMITS));
    expect(err.code).toBe('VALIDATION_FAILED');
  });

  it('a file:// URL stays rejected even when the test transport is installed: the hook only rewrites AFTER validation', async () => {
    const err = await failure(loadGithub('file:///etc/passwd', undefined, LIMITS, { testHooks: hooks(bareUrl) }));
    expect(err.code).toBe('VALIDATION_FAILED');
  });

  it('without test hooks the file transport is not enabled in the arguments or the environment', () => {
    const args = buildCloneArgs({ cloneUrl: 'https://github.com/a/b.git', targetDir: 'x', maxFileKb: 10 });
    expect(args.join(' ')).not.toContain('protocol.file.allow');
    expect(buildGitEnv({ homeDir: 'h', base: {} }).GIT_ALLOW_PROTOCOL).toBe('https');
  });

  it('listBranches validates the URL', async () => {
    const err = await failure(listBranches('file:///x'));
    expect(err.code).toBe('VALIDATION_FAILED');
  });

  it('listBranches reads refs from a real local repository', async () => {
    const r = await listBranches(URL_OK, { testHooks: hooks(bareUrl) });
    expect(r.branches.sort()).toEqual(['dev', 'main']);
    expect(r.defaultBranch).toBe('main');
  });
});

/* ------------------------------------------------------------ limits enforced during the clone */

describe('limits are enforced DURING the clone (S-2)', () => {
  it('kills the clone when the size limit is exceeded and never waits for it to finish', async () => {
    // The fake "git" writes 2 MB into the target directory and then hangs for a minute. Only a live size
    // check can end this test quickly with a size error.
    const script = `
      const fs = require('fs'); const dir = process.argv[process.argv.length - 1];
      fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(dir + '/big.bin', Buffer.alloc(2 * 1024 * 1024));
      setTimeout(() => {}, 60000);`;
    const before = trackedTempDirs();
    const started = Date.now();
    const err = await failure(
      loadGithub(URL_OK, undefined, { maxFiles: 1000, maxMb: 1, cloneTimeoutSec: 50 }, { testHooks: fakeGit(script), pollMs: 20 }),
    );
    expect(err.status).toBe(422);
    expect(err.message).toMatch(/larger than 1 MB/);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(trackedTempDirs()).toEqual(before);
  });

  it('kills the clone when the file-count limit is exceeded', async () => {
    const script = `
      const fs = require('fs'); const dir = process.argv[process.argv.length - 1];
      fs.mkdirSync(dir, { recursive: true });
      for (let i = 0; i < 30; i++) fs.writeFileSync(dir + '/f' + i + '.txt', 'x');
      setTimeout(() => {}, 60000);`;
    const err = await failure(
      loadGithub(URL_OK, undefined, { maxFiles: 10, maxMb: 50, cloneTimeoutSec: 50 }, { testHooks: fakeGit(script), pollMs: 20 }),
    );
    expect(err.message).toMatch(/more than 10 files/);
  });

  it('does not count .git metadata towards the file limit', async () => {
    const root = await createTempDir('arcwise-measure-');
    try {
      await mkdir(path.join(root, '.git', 'objects'), { recursive: true });
      for (let i = 0; i < 5; i++) await writeFile(path.join(root, '.git', 'objects', `o${i}`), 'x');
      await writeFile(path.join(root, 'a.ts'), 'abc');
      const u = await measureDir(root);
      expect(u.files).toBe(1);
      expect(u.bytes).toBe(8);
    } finally {
      await removeTempDir(root);
    }
  });

  it('kills the whole process on timeout and cleans up', async () => {
    const script = `setTimeout(() => {}, 60000);`;
    const before = trackedTempDirs();
    const started = Date.now();
    const err = await failure(
      loadGithub(URL_OK, undefined, { ...LIMITS, cloneTimeoutSec: 0.4 }, { testHooks: fakeGit(script), pollMs: 20 }),
    );
    expect(err.code).toBe('UPSTREAM_FAILED');
    expect(err.message).toMatch(/longer than/);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(trackedTempDirs()).toEqual(before);
  });

  it('passes the hardening flags and a minimal environment to the git process (secrets never reach it)', async () => {
    const outFile = path.join(sandbox, 'argv-env.json');
    const script = `
      require('fs').writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ argv: process.argv.slice(1), env: process.env }));
      process.exit(1);`;
    const saved = { ...process.env };
    process.env.DATABASE_URL = 'postgres://user:SUPERSECRET@db/x';
    process.env.ANTHROPIC_API_KEY = 'sk-ant-SUPERSECRET';
    process.env.ARCWISE_SESSION_SECRET = 'SUPERSECRET'.repeat(4);
    try {
      await failure(loadGithub(URL_OK, 'dev', { ...LIMITS, maxFileKb: 77 }, { testHooks: fakeGit(script) }));
    } finally {
      process.env = saved;
    }
    const seen = JSON.parse(await readFile(outFile, 'utf8')) as { argv: string[]; env: Record<string, string> };
    const joined = seen.argv.join(' ');
    expect(joined).toContain(`core.hooksPath=${NULL_DEVICE}`);
    for (const flag of [
      'core.symlinks=false',
      'core.fsmonitor=false',
      'protocol.allow=never',
      'transfer.fsckObjects=true',
      'submodule.recurse=false',
      '--no-recurse-submodules',
      '--depth 1',
      '--single-branch',
      '--no-tags',
      '--filter=blob:limit=77k',
      '--branch dev',
    ])
      expect(joined).toContain(flag);
    expect(seen.argv.indexOf('--')).toBeGreaterThan(seen.argv.indexOf('clone'));
    expect(JSON.stringify(seen.env)).not.toContain('SUPERSECRET');
    expect(seen.env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(seen.env.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(seen.env.GIT_CONFIG_GLOBAL).toBe(NULL_DEVICE);
    expect(seen.env.GIT_ALLOW_PROTOCOL).toBe('file'); // test transport only; production value is asserted in the env-builder tests
  });
});

/* ------------------------------------------------------------ environment builder and arguments */

describe('buildGitEnv', () => {
  const secrets = {
    PATH: '/usr/bin',
    DATABASE_URL: 'postgres://u:p@h/db',
    ANTHROPIC_API_KEY: 'sk-ant-x',
    ARCWISE_SESSION_SECRET: 's'.repeat(40),
    GITHUB_CLIENT_SECRET: 'ghs',
    REDIS_URL: 'redis://x',
    AWS_SECRET_ACCESS_KEY: 'aws',
    GIT_SSH_COMMAND: 'evil',
    GIT_EXEC_PATH: '/evil',
    GIT_CONFIG_COUNT: '1',
    HOME: '/home/real',
    NODE_OPTIONS: '--require evil',
  };

  it('keeps only the allow-list and forces the safe git settings', () => {
    const env = buildGitEnv({ homeDir: '/private/home', base: secrets });
    expect(Object.keys(env).sort()).toEqual(
      [
        'PATH',
        'HOME',
        'USERPROFILE',
        'XDG_CONFIG_HOME',
        'GIT_CONFIG_NOSYSTEM',
        'GIT_CONFIG_GLOBAL',
        'GIT_TERMINAL_PROMPT',
        'GIT_ASKPASS',
        'GIT_ALLOW_PROTOCOL',
      ].sort(),
    );
    expect(env.HOME).toBe('/private/home');
    expect(env.GIT_CONFIG_GLOBAL).toBe(NULL_DEVICE);
    expect(env.GIT_ALLOW_PROTOCOL).toBe('https');
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(JSON.stringify(env)).not.toMatch(/postgres|sk-ant|redis|evil|aws/);
  });

  it('matches Windows variable names case-insensitively', () => {
    const env = buildGitEnv({ homeDir: 'h', base: { Path: 'C:\\x', SystemRoot: 'C:\\Windows', TEMP: 'C:\\t', Secret: 'no' } });
    expect(env.Path).toBe('C:\\x');
    expect(env.SystemRoot).toBe('C:\\Windows');
    expect(env.TEMP).toBe('C:\\t');
    expect(env.Secret).toBeUndefined();
  });

  it('drops variables with undefined values', () => {
    expect(buildGitEnv({ homeDir: 'h', base: { PATH: undefined } }).PATH).toBeUndefined();
  });
});

describe('temp directory registry', () => {
  it('creates private random directories and the exit hook removes them', async () => {
    const a = await createTempDir('arcwise-reg-');
    const b = await createTempDir('arcwise-reg-');
    expect(a).not.toBe(b);
    expect(trackedTempDirs()).toEqual(expect.arrayContaining([a, b]));
    cleanupTrackedTempDirsSync();
    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(false);
    expect(trackedTempDirs()).toEqual([]);
  });
});

/* ------------------------------------------------------------ the walk and readText */

describe('walkRepo and readText', () => {
  async function tree(files: Record<string, string | Buffer>): Promise<{ root: string; done: () => Promise<void> }> {
    const base = await mkdtemp(path.join(tmpdir(), 'arcwise-walk-'));
    const root = path.join(base, 'repo');
    for (const [rel, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
      await writeFile(path.join(root, rel), content);
    }
    return { root, done: () => rm(base, { recursive: true, force: true }) };
  }

  it('rejects traversal and absolute prompt-file paths but reads legitimate ones', async () => {
    const t = await tree({ 'prompts/p.md': 'ok', 'a.ts': 'export {};' });
    await writeFile(path.join(path.dirname(t.root), 'outside.txt'), 'OUTSIDE');
    const src = await walkRepo(t.root, 'c', 'main', LIMITS, t.done);
    expect(await src.readText('prompts/p.md')).toBe('ok');
    expect(await src.readText('./prompts//p.md')).toBe('ok');
    expect(await src.readText('../outside.txt')).toBeNull();
    expect(await src.readText('prompts/../../outside.txt')).toBeNull();
    expect(await src.readText(path.join(path.dirname(t.root), 'outside.txt'))).toBeNull();
    expect(await src.readText('/etc/passwd')).toBeNull();
    expect(await src.readText('C:/Windows/win.ini')).toBeNull();
    expect(await src.readText('..\\outside.txt')).toBeNull();
    expect(await src.readText('prompts/p.md\u0000')).toBeNull();
    expect(await src.readText('missing.md')).toBeNull();
    await src.cleanup();
  });

  it('skips oversized and binary files and enforces the per-file cap in readText', async () => {
    const t = await tree({
      'small.ts': 'export {};',
      'big.ts': 'x'.repeat(3 * 1024),
      'bin.ts': Buffer.from([0x65, 0x00, 0x66]),
      'notes/big.md': 'y'.repeat(3 * 1024),
    });
    const src = await walkRepo(t.root, 'c', 'main', { ...LIMITS, maxFileKb: 2 }, t.done);
    expect(src.files.map(f => f.path)).toEqual(['small.ts']);
    expect(src.skipped).toMatchObject({ 'over 2 KB': 1, binary: 1, 'not code': 1 });
    expect(await src.readText('notes/big.md')).toBeNull();
    await src.cleanup();
  });

  it('enforces the file-count and total-size limits in the walk', async () => {
    const t = await tree({ 'a.ts': 'x', 'b.ts': 'x', 'c.ts': 'x' });
    await expect(walkRepo(t.root, 'c', 'main', { maxFiles: 2, maxMb: 10 }, t.done)).rejects.toThrow(/more than 2 files/);
    const t2 = await tree({ 'a.ts': 'x'.repeat(1.5 * 1024 * 1024) });
    await expect(walkRepo(t2.root, 'c', 'main', { maxFiles: 10, maxMb: 1, maxFileKb: 5000 }, t2.done)).rejects.toThrow(/larger than 1 MB/);
    await t.done();
    await t2.done();
  });

  it('does not follow symlinks in the walk or in readText (skipped where the OS forbids symlinks)', async ctx => {
    const t = await tree({ 'src/a.ts': 'export {};', 'prompts/ok.md': 'fine' });
    const secret = path.join(path.dirname(t.root), 'secret.ts');
    await writeFile(secret, 'const SECRET = 1;');
    await mkdir(path.join(path.dirname(t.root), 'outdir'));
    await writeFile(path.join(path.dirname(t.root), 'outdir', 'x.md'), 'OUTDIR');
    try {
      await symlink(secret, path.join(t.root, 'src', 'leak.ts'));
      await symlink(secret, path.join(t.root, 'prompts', 'leak.md'));
      await symlink(path.join(path.dirname(t.root), 'outdir'), path.join(t.root, 'linked'), 'dir');
    } catch (e) {
      await t.done();
      if ((e as NodeJS.ErrnoException).code === 'EPERM')
        return ctx.skip(true, 'This OS refuses to create symlinks without privilege (EPERM); runs on Linux CI.');
      throw e;
    }
    const src = await walkRepo(t.root, 'c', 'main', LIMITS, t.done);
    expect(src.files.map(f => f.path)).toEqual(['src/a.ts']);
    expect(src.skipped.symlink).toBeGreaterThanOrEqual(3);
    expect(await src.readText('prompts/leak.md')).toBeNull();
    expect(await src.readText('linked/x.md')).toBeNull();
    expect(await src.readText('prompts/ok.md')).toBe('fine');
    await src.cleanup();
  });
});

describe('git is the real binary used by these tests', () => {
  it('reports a version (guards against a silently faked toolchain)', () => {
    expect(git(sandbox, '--version')).toMatch(/^git version/);
  });
});
