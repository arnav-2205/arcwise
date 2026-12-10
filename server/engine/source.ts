/**
 * Loading a repository for analysis. Every repository is hostile input: we only ever READ its files, never execute
 * anything from it. See server/security/{repoUrl,gitFetch,paths}.ts for the hardening primitives used here.
 */
import { cp, lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { AppError, badRequest, unprocessable } from '../http/errors';
import {
  createPrivateHome,
  createTempDir,
  buildCloneArgs,
  buildGitEnv,
  GitFetchError,
  hardenedConfigArgs,
  removeTempDir,
  runGit,
} from '../security/gitFetch';
import type { GitCommand } from '../security/gitFetch';
import { isInside, PathRejectedError, resolveInside } from '../security/paths';
import { parseRefName, parseRepoUrl } from '../security/repoUrl';

export interface SourceFile {
  path: string; // repo-relative, forward slashes
  text: string;
  language: string;
  isTest: boolean;
}

export interface RepoSource {
  root: string;
  commit: string;
  branch: string;
  files: SourceFile[];
  /** Files skipped for size or type, by reason. */
  skipped: Record<string, number>;
  /** Raw text of lockfiles and dependency manifests, for the OSV check. */
  manifests: { path: string; text: string }[];
  /** Text files that are not code but may hold prompts (.txt, .md, .prompt, .j2). */
  readText(rel: string): Promise<string | null>;
  cleanup(): Promise<void>;
}

/** Limits are parameters: the caller passes Env values. Nothing here reads process.env. */
export interface RepoLimits {
  maxFiles: number;
  maxMb: number;
  /** Per-file cap in KB (default 1000). Larger files are skipped, never read. */
  maxFileKb?: number;
  /** Wall-clock limit for the clone (default 120). */
  cloneTimeoutSec?: number;
}

/**
 * TEST-ONLY injection point. It is a separate, explicitly named parameter that no request handler has any reason to
 * construct: the URL and branch that arrive from a request are always validated by parseRepoUrl/parseRefName first,
 * and neither can name a hook. The lead must never forward request data into this object.
 */
export interface SourceTestHooks {
  /** Rewrites the (already validated) clone URL, e.g. to a local bare repository. Also enables the `file` transport. */
  resolveUrl?: (cloneUrl: string) => string;
  /** Replaces the git executable (tests use a fake process to exercise the timeout and size kills). */
  gitCommand?: GitCommand;
}

export interface LoadOptions {
  log?: { warn: (obj: Record<string, unknown>, msg: string) => void };
  /** Poll interval for live size enforcement during the clone (default 250 ms). */
  pollMs?: number;
  testHooks?: SourceTestHooks;
}

/** Legacy API kept for existing callers (routes.ts). Returns null when the URL is not an acceptable GitHub URL. */
export function parseGithubUrl(url: string): { owner: string; repo: string; url: string } | null {
  try {
    // Only surrounding spaces are forgiven (copy/paste); every other oddity is rejected by the strict parser.
    const p = parseRepoUrl(String(url).replace(/^ +| +$/g, ''));
    return { owner: p.owner, repo: p.repo, url: p.cloneUrl };
  } catch (e) {
    if (e instanceof AppError) return null;
    throw e;
  }
}

const LANG: Record<string, string> = {
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.mts': 'TypeScript',
  '.cts': 'TypeScript',
  '.js': 'JavaScript',
  '.jsx': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.py': 'Python',
};

// Mirrors the spirit of the upstream ignore-filter: generated, vendored and dependency folders.
const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  'coverage',
  'vendor',
  '__pycache__',
  '.venv',
  'venv',
  'env',
  '.tox',
  '.mypy_cache',
  '.pytest_cache',
  'target',
  '.turbo',
  '.cache',
  'site-packages',
]);
const MANIFESTS = new Set(['package-lock.json', 'requirements.txt', 'package.json', 'pyproject.toml']);
const DEFAULT_MAX_FILE_KB = 1000;
const MANIFEST_MAX_BYTES = 20_000_000;
const DEFAULT_CLONE_TIMEOUT_SEC = 120;

const URL_HELP = 'Enter a GitHub URL like https://github.com/owner/repo';

function minimalEnv(home: string, hooks: SourceTestHooks | undefined): Record<string, string> {
  return buildGitEnv({ homeDir: home, allowFileTransport: !!hooks?.resolveUrl });
}

export async function listBranches(
  url: string,
  options: LoadOptions & { timeoutMs?: number } = {},
): Promise<{ branches: string[]; defaultBranch: string | null }> {
  const gh = parseGithubUrl(url);
  if (!gh) throw badRequest(URL_HELP);
  const hooks = options.testHooks;
  const container = await createTempDir('arcwise-ls-');
  try {
    const home = await createPrivateHome(container);
    const target = hooks?.resolveUrl ? hooks.resolveUrl(gh.url) : gh.url;
    const args = [
      ...hardenedConfigArgs({ allowFileTransport: !!hooks?.resolveUrl }),
      'ls-remote',
      '--symref',
      '--',
      target,
      'HEAD',
      'refs/heads/*',
    ];
    const { stdout } = await runGit(
      args,
      minimalEnv(home, hooks),
      { timeoutMs: options.timeoutMs ?? 20_000 },
      { command: hooks?.gitCommand },
    );
    const branches: string[] = [];
    let defaultBranch: string | null = null;
    for (const line of stdout.split('\n')) {
      const sym = /^ref: refs\/heads\/(\S+)\s+HEAD/.exec(line);
      if (sym) defaultBranch = sym[1];
      const h = /\trefs\/heads\/(.+)$/.exec(line);
      if (h) branches.push(h[1]);
    }
    return { branches, defaultBranch };
  } catch (e) {
    if (e instanceof GitFetchError)
      throw mapGitError(e, {
        branch: undefined,
        limits: { maxFiles: 0, maxMb: 0 },
        timeoutSec: options.timeoutMs ? options.timeoutMs / 1000 : 20,
      });
    throw e;
  } finally {
    await removeTempDir(container);
  }
}

function mapGitError(e: GitFetchError, ctx: { branch: string | undefined; limits: RepoLimits; timeoutSec: number }): AppError {
  switch (e.code) {
    case 'SIZE_LIMIT':
      return unprocessable(`The repository is larger than ${ctx.limits.maxMb} MB, the current limit.`);
    case 'FILE_LIMIT':
      return unprocessable(`The repository has more than ${ctx.limits.maxFiles.toLocaleString()} files, the current limit.`);
    case 'TIMEOUT':
      return new AppError('UPSTREAM_FAILED', `Cloning took longer than ${ctx.timeoutSec} seconds and was stopped.`);
    case 'NOT_FOUND':
      return unprocessable('GitHub could not find that repository. Check the URL. Private repositories need the Arcwise GitHub App.');
    case 'BRANCH_NOT_FOUND':
      return unprocessable(`Branch "${ctx.branch ?? ''}" does not exist in that repository.`);
    default:
      return new AppError('UPSTREAM_FAILED', 'Cloning failed: ' + e.stderrTail);
  }
}

export async function loadGithub(
  url: string,
  branch: string | undefined,
  limits: RepoLimits,
  options: LoadOptions = {},
): Promise<RepoSource> {
  const gh = parseGithubUrl(url);
  if (!gh) throw badRequest(URL_HELP);
  const ref = branch ? parseRefName(branch) : undefined;
  const hooks = options.testHooks;
  const timeoutSec = limits.cloneTimeoutSec ?? DEFAULT_CLONE_TIMEOUT_SEC;
  const maxFileKb = limits.maxFileKb ?? DEFAULT_MAX_FILE_KB;

  const container = await createTempDir('arcwise-');
  const target = path.join(container, 'repo');
  try {
    const home = await createPrivateHome(container);
    const env = minimalEnv(home, hooks);
    const args = buildCloneArgs({
      cloneUrl: hooks?.resolveUrl ? hooks.resolveUrl(gh.url) : gh.url,
      targetDir: target,
      branch: ref,
      maxFileKb,
      allowFileTransport: !!hooks?.resolveUrl,
    });
    try {
      await runGit(
        args,
        env,
        {
          timeoutMs: timeoutSec * 1000,
          maxBytes: limits.maxMb * 1024 * 1024,
          maxFiles: limits.maxFiles,
          watchDir: target,
          pollMs: options.pollMs,
        },
        { command: hooks?.gitCommand },
      );
    } catch (e) {
      if (e instanceof GitFetchError) {
        options.log?.warn({ code: e.code }, 'clone rejected');
        throw mapGitError(e, { branch: ref, limits, timeoutSec });
      }
      throw e;
    }
    const gitCwd = { cwd: target, command: hooks?.gitCommand };
    const commit = (await runGit([...hardenedConfigArgs(), 'rev-parse', 'HEAD'], env, { timeoutMs: 20_000 }, gitCwd)).stdout.trim();
    const actualBranch =
      ref ??
      (await runGit([...hardenedConfigArgs(), 'rev-parse', '--abbrev-ref', 'HEAD'], env, { timeoutMs: 20_000 }, gitCwd)).stdout.trim();
    return await walkRepo(target, commit, actualBranch, limits, () => removeTempDir(container));
  } catch (e) {
    await removeTempDir(container);
    throw e;
  }
}

export async function loadFixture(fixtureDir: string, limits: RepoLimits): Promise<RepoSource> {
  const dir = await createTempDir('arcwise-');
  try {
    await cp(fixtureDir, dir, { recursive: true, filter: src => !src.endsWith('expected.json') });
    return await walkRepo(dir, 'fixture', 'main', limits, () => removeTempDir(dir));
  } catch (e) {
    await removeTempDir(dir);
    throw e;
  }
}

/**
 * Reads a directory tree without ever following a link: lstat only, symlinks counted and skipped, special files
 * skipped, every file's realpath verified to be inside the root, size and count limits enforced.
 */
export async function walkRepo(
  root: string,
  commit: string,
  branch: string,
  limits: RepoLimits,
  cleanupFn: () => Promise<void>,
): Promise<RepoSource> {
  const maxFileBytes = (limits.maxFileKb ?? DEFAULT_MAX_FILE_KB) * 1024;
  const files: SourceFile[] = [];
  const manifests: { path: string; text: string }[] = [];
  const skipped: Record<string, number> = {};
  let total = 0,
    bytes = 0;
  const skip = (r: string) => {
    skipped[r] = (skipped[r] ?? 0) + 1;
  };
  const realRoot = await realpath(root);

  async function visit(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      let s;
      try {
        s = await lstat(abs); // never stat(): that would follow links
      } catch {
        skip('unreadable');
        continue;
      }
      if (s.isSymbolicLink()) {
        skip('symlink');
        continue;
      }
      if (s.isDirectory()) {
        if (!IGNORE_DIRS.has(e.name) && !e.name.startsWith('.')) await visit(abs);
        continue;
      }
      if (!s.isFile()) {
        skip('special file');
        continue;
      }
      total++;
      if (total > limits.maxFiles)
        throw unprocessable(`The repository has more than ${limits.maxFiles.toLocaleString()} files, the current limit.`);
      bytes += s.size;
      if (bytes > limits.maxMb * 1024 * 1024) throw unprocessable(`The repository is larger than ${limits.maxMb} MB, the current limit.`);
      const ext = path.extname(e.name).toLowerCase();
      const lang = LANG[ext];
      const isManifest = MANIFESTS.has(e.name);
      if (!lang && !isManifest) {
        skip('not code');
        continue;
      }
      // Defence in depth against a link in a parent directory that readdir did not report as one (e.g. junctions).
      let real: string;
      try {
        real = await realpath(abs);
      } catch {
        skip('unreadable');
        continue;
      }
      if (!isInside(realRoot, real)) {
        skip('outside root');
        continue;
      }
      if (isManifest) {
        if (s.size > MANIFEST_MAX_BYTES) skip('manifest too large');
        else {
          try {
            manifests.push({ path: rel, text: await readFile(real, 'utf8') });
          } catch {
            skip('unreadable');
          }
        }
      }
      if (!lang) {
        if (!isManifest) skip('not code');
        continue;
      }
      if (/\.d\.ts$|\.min\.js$/.test(e.name)) {
        skip('generated');
        continue;
      }
      if (s.size > maxFileBytes) {
        skip(`over ${limits.maxFileKb ?? DEFAULT_MAX_FILE_KB} KB`);
        continue;
      }
      let buf: Buffer;
      try {
        buf = await readFile(real);
      } catch {
        skip('unreadable');
        continue;
      }
      if (buf.includes(0)) {
        skip('binary');
        continue;
      }
      const text = buf.toString('utf8');
      const isTest =
        /(^|\/)(__tests__|tests?|spec)\//.test(rel) || /\.(test|spec)\.[a-z]+$/.test(rel) || /(^|\/)test_[^/]+\.py$|_test\.py$/.test(rel);
      files.push({ path: rel, text, language: lang, isTest });
    }
  }
  await visit(root);
  files.sort((a, b) => a.path.localeCompare(b.path));

  return {
    root,
    commit,
    branch,
    files,
    skipped,
    manifests,
    async readText(rel: string): Promise<string | null> {
      try {
        const { abs, stats } = await resolveInside(root, rel);
        if (!stats.isFile() || stats.size > maxFileBytes) return null;
        const buf = await readFile(abs);
        return buf.includes(0) ? null : buf.toString('utf8');
      } catch (e) {
        if (e instanceof PathRejectedError) return null; // traversal, symlink, absolute path or missing: never read
        if ((e as NodeJS.ErrnoException).code) return null; // unreadable file: treated as absent
        throw e;
      }
    },
    cleanup: cleanupFn,
  };
}
