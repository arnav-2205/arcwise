/**
 * Hardened git execution for hostile repositories.
 *
 * Threat model: the repository (its content, config-like files, refs, hooks, submodules, size) is attacker-controlled,
 * and so is the remote's behaviour. We therefore
 *  - give git a MINIMAL environment, so server secrets (DATABASE_URL, ANTHROPIC_API_KEY, the session secret, ...)
 *    cannot reach git, its credential helpers, or any hook;
 *  - disable hooks, symlink checkout, fsmonitor, submodules, and every transport but https;
 *  - enforce size and file-count limits WHILE cloning (a poller kills the process the moment a limit is exceeded);
 *  - kill the whole process tree on timeout;
 *  - clone into a private, randomly named 0700 directory tracked in a registry that is cleaned on exit.
 * Limits arrive as parameters; this module never reads process.env except to copy an allow-list of OS variables.
 */
import { spawn } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/* ------------------------------------------------------------------ environment */

/** Git for Windows rejects the Win32 device path that os.devNull returns (\.
ul); it accepts the bare name NUL. */
export const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

const ENV_ALLOW = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'COMSPEC', 'PATHEXT', 'TMPDIR', 'LANG', 'LC_ALL']);

export interface GitEnvOptions {
  /** A private, empty directory used as HOME so no user config or credential store is found. */
  homeDir: string;
  /** Source of the allow-listed OS variables. Defaults to process.env. */
  base?: Record<string, string | undefined>;
  /** Test-only: permit the `file` transport instead of `https`. */
  allowFileTransport?: boolean;
}

/** Builds the child environment from an allow-list. Anything not listed (every secret) is dropped. */
export function buildGitEnv(opts: GitEnvOptions): Record<string, string> {
  const base = opts.base ?? process.env;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && ENV_ALLOW.has(key.toUpperCase())) env[key] = value;
  }
  env.HOME = opts.homeDir;
  env.USERPROFILE = opts.homeDir;
  env.XDG_CONFIG_HOME = opts.homeDir;
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = NULL_DEVICE;
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_ASKPASS = 'echo';
  env.GIT_ALLOW_PROTOCOL = opts.allowFileTransport ? 'file' : 'https';
  return env;
}

/** `-c` flags applied to every git invocation. */
export function hardenedConfigArgs(opts: { allowFileTransport?: boolean } = {}): string[] {
  const cfg = [
    `core.hooksPath=${NULL_DEVICE}`,
    'core.symlinks=false',
    'core.fsmonitor=false',
    'protocol.allow=never',
    opts.allowFileTransport ? 'protocol.file.allow=always' : 'protocol.https.allow=always',
    'transfer.fsckObjects=true',
    'submodule.recurse=false',
  ];
  return cfg.flatMap(c => ['-c', c]);
}

export interface CloneArgsInput {
  cloneUrl: string;
  targetDir: string;
  branch?: string;
  maxFileKb: number;
  allowFileTransport?: boolean;
}

export function buildCloneArgs(i: CloneArgsInput): string[] {
  const args = [
    ...hardenedConfigArgs({ allowFileTransport: i.allowFileTransport }),
    'clone',
    '--no-recurse-submodules',
    '--depth',
    '1',
    '--single-branch',
    '--no-tags',
    `--filter=blob:limit=${i.maxFileKb}k`,
    '--template=', // no sample hooks copied into .git/hooks
  ];
  if (i.branch) args.push('--branch', i.branch);
  args.push('--', i.cloneUrl, i.targetDir);
  return args;
}

/* ------------------------------------------------------------------ temp directory registry */

const registry = new Set<string>();
let handlersInstalled = false;

function cleanupAllSync(): void {
  for (const dir of registry) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort during process exit: nothing useful can be done, and throwing would mask the real exit reason.
    }
  }
  registry.clear();
}

function installExitHandlers(): void {
  if (handlersInstalled) return;
  handlersInstalled = true;
  process.on('exit', cleanupAllSync);
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, () => {
      cleanupAllSync();
      // Adding a listener suppresses Node's default "exit on signal". Restore it only when we are the sole listener;
      // otherwise the application's own graceful shutdown owns the exit.
      if (process.listenerCount(sig) === 1) process.exit(sig === 'SIGTERM' ? 143 : 130);
    });
  }
}

/** Creates a random-named directory (mode 0700) under the OS temp dir and registers it for cleanup. */
export async function createTempDir(prefix = 'arcwise-'): Promise<string> {
  installExitHandlers();
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  registry.add(dir);
  await chmod(dir, 0o700).catch(() => undefined); // no-op on Windows, where mkdtemp ACLs already restrict to the user
  return dir;
}

export async function removeTempDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  registry.delete(dir);
}

/** Registered directories still alive (exposed for tests and diagnostics). */
export function trackedTempDirs(): string[] {
  return [...registry];
}

/** Test hook: removes everything synchronously, exactly as the process-exit handler does. */
export function cleanupTrackedTempDirsSync(): void {
  cleanupAllSync();
}

/* ------------------------------------------------------------------ directory measurement */

export interface DirUsage {
  bytes: number;
  /** Files outside the `.git` directory (the checked-out tree). */
  files: number;
}

/** Walks `dir` with lstat only (never follows links) and totals bytes and checked-out file count. */
export async function measureDir(dir: string): Promise<DirUsage> {
  const usage: DirUsage = { bytes: 0, files: 0 };
  async function visit(d: string, inGit: boolean): Promise<void> {
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      return; // the directory vanished or is not readable while git is writing: measure what is there
    }
    for (const e of entries) {
      const abs = path.join(d, e.name);
      if (e.isDirectory()) {
        await visit(abs, inGit || (d === dir && e.name === '.git'));
        continue;
      }
      try {
        const s = await lstat(abs);
        usage.bytes += s.size;
        if (!inGit) usage.files++;
      } catch {
        // File removed between readdir and lstat (git renames temp files): skip it.
      }
    }
  }
  await visit(dir, false);
  return usage;
}

/* ------------------------------------------------------------------ process execution */

/** Kills a process and all of its children. */
export function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    const k = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    k.on('error', () => undefined); // taskkill missing: the direct kill below still runs
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already exited.
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL'); // the child leads its own process group (detached: true)
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already exited.
    }
  }
}

export type GitFailureCode = 'TIMEOUT' | 'SIZE_LIMIT' | 'FILE_LIMIT' | 'NOT_FOUND' | 'BRANCH_NOT_FOUND' | 'FAILED';

export class GitFetchError extends Error {
  constructor(
    readonly code: GitFailureCode,
    message: string,
    readonly stderrTail = '',
  ) {
    super(message);
    this.name = 'GitFetchError';
  }
}

export interface RunLimits {
  timeoutMs: number;
  /** When set, `watchDir` is polled and the process killed once exceeded. */
  maxBytes?: number;
  maxFiles?: number;
  watchDir?: string;
  pollMs?: number;
}

export interface GitCommand {
  file: string;
  /** Arguments placed before the git arguments (tests use this to run a fake git through node). */
  prefixArgs?: string[];
}

export interface RunResult {
  stdout: string;
  stderr: string;
}

const OUTPUT_CAP = 1 << 20;

/** Runs git with a hardened environment, a timeout that kills the process tree, and optional live size polling. */
export function runGit(
  gitArgs: string[],
  env: Record<string, string>,
  limits: RunLimits,
  options: { cwd?: string; command?: GitCommand } = {},
): Promise<RunResult> {
  const command = options.command ?? { file: 'git' };
  return new Promise<RunResult>((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let killedFor: GitFailureCode | null = null;
    let polling = false;
    const child = spawn(command.file, [...(command.prefixArgs ?? []), ...gitArgs], {
      env: env as NodeJS.ProcessEnv,
      cwd: options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    child.stdout.on('data', (b: Buffer) => {
      if (stdout.length < OUTPUT_CAP) stdout += b.toString('utf8');
    });
    child.stderr.on('data', (b: Buffer) => {
      stderr += b.toString('utf8');
      if (stderr.length > 64_000) stderr = stderr.slice(-32_000);
    });

    const kill = (why: GitFailureCode) => {
      if (killedFor) return;
      killedFor = why;
      killTree(child.pid);
    };
    const timer = setTimeout(() => kill('TIMEOUT'), limits.timeoutMs);
    let poller: NodeJS.Timeout | undefined;
    if (limits.watchDir && (limits.maxBytes !== undefined || limits.maxFiles !== undefined)) {
      const watchDir = limits.watchDir;
      poller = setInterval(() => {
        if (polling || killedFor || settled) return;
        polling = true;
        measureDir(watchDir)
          .then(u => {
            if (limits.maxBytes !== undefined && u.bytes > limits.maxBytes) kill('SIZE_LIMIT');
            else if (limits.maxFiles !== undefined && u.files > limits.maxFiles) kill('FILE_LIMIT');
          })
          .catch(() => undefined) // a failed measurement must not abort the clone; the post-clone walk enforces limits again
          .finally(() => {
            polling = false;
          });
      }, limits.pollMs ?? 250);
    }

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (poller) clearInterval(poller);
      fn();
    };
    child.on('error', e => finish(() => reject(new GitFetchError('FAILED', `Could not start git: ${e.message}`))));
    child.on('close', code => {
      finish(() => {
        if (killedFor) {
          const msg =
            killedFor === 'TIMEOUT'
              ? 'Cloning took longer than the configured timeout.'
              : killedFor === 'SIZE_LIMIT'
                ? 'The repository exceeded the size limit while cloning.'
                : 'The repository exceeded the file-count limit while cloning.';
          reject(new GitFetchError(killedFor, msg, stderr.slice(-300)));
        } else if (code === 0) resolve({ stdout, stderr });
        else reject(classify(stderr));
      });
    });
  });
}

function classify(stderr: string): GitFetchError {
  const tail = stderr.split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300);
  if (/Remote branch .* not found/i.test(stderr)) return new GitFetchError('BRANCH_NOT_FOUND', 'Branch not found.', tail);
  if (/not found|Repository not found|could not read Username|does not appear to be a git repository/i.test(stderr))
    return new GitFetchError('NOT_FOUND', 'Repository not found.', tail);
  return new GitFetchError('FAILED', 'git failed.', tail);
}

/** Creates the private home directory used for HOME. */
export async function createPrivateHome(parent: string): Promise<string> {
  const home = path.join(parent, 'home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  return home;
}
