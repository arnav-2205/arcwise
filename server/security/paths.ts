/**
 * Path containment for untrusted repositories (audit S-1).
 *
 * A cloned repository is hostile input: it may contain symlinks (or, on Windows, junctions) that point outside the
 * clone, e.g. `prompts/support.md -> /etc/passwd`. `resolveInside` is the single choke point every reader must use:
 *   1. the relative path is validated syntactically (no absolute paths, drive letters, `..`, NUL, backslashes);
 *   2. every component is `lstat`ed and a symlink anywhere on the path is refused (never followed);
 *   3. the final `realpath` must still be inside the realpath of the root (defence in depth: junctions, bind mounts).
 */
import { lstat, realpath } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import path from 'node:path';

export type PathRejection = 'invalid' | 'symlink' | 'outside' | 'missing';

export class PathRejectedError extends Error {
  constructor(
    readonly reason: PathRejection,
    message: string,
  ) {
    super(message);
    this.name = 'PathRejectedError';
  }
}

const MAX_REL_LENGTH = 1024;
// eslint-disable-next-line no-control-regex -- rejecting control characters (including NUL) is the point.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * Validates a repo-relative path and returns its normalised segments. Throws PathRejectedError('invalid').
 * Backslashes are rejected on every platform: repository paths use forward slashes, and on Windows a backslash
 * is a separator, so allowing it would let `..\\..\\x` slip past a forward-slash-only `..` check.
 */
export function safeSegments(rel: unknown): string[] {
  if (typeof rel !== 'string' || rel.length === 0) throw new PathRejectedError('invalid', 'Path must be a non-empty string.');
  if (rel.length > MAX_REL_LENGTH) throw new PathRejectedError('invalid', 'Path is too long.');
  if (CONTROL_CHARS.test(rel)) throw new PathRejectedError('invalid', 'Path contains control characters.');
  if (rel.includes('\\')) throw new PathRejectedError('invalid', 'Path contains a backslash.');
  if (rel.startsWith('/')) throw new PathRejectedError('invalid', 'Absolute paths are not allowed.');
  if (rel.includes(':')) throw new PathRejectedError('invalid', 'Colons (drive letters, NTFS streams) are not allowed.');
  const out: string[] = [];
  for (const seg of rel.split('/')) {
    if (seg === '' || seg === '.') continue;
    // Windows silently strips trailing dots and spaces, so ".. " or "..." would alias "..".
    if (/^\.{2,} *$/.test(seg)) throw new PathRejectedError('invalid', 'Parent-directory segments are not allowed.');
    out.push(seg);
  }
  if (out.length === 0) throw new PathRejectedError('invalid', 'Path is empty.');
  return out;
}

export function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Resolves `rel` under `root`, refusing symlinks and escapes. Returns the absolute path and its lstat result.
 * Throws PathRejectedError ('invalid' | 'symlink' | 'outside' | 'missing'). Never follows a link.
 */
export async function resolveInside(root: string, rel: string): Promise<{ abs: string; stats: Stats }> {
  const segments = safeSegments(rel);
  const rootAbs = path.resolve(root);
  let current = rootAbs;
  let stats: Stats | null = null;
  for (const seg of segments) {
    current = path.join(current, seg);
    try {
      stats = await lstat(current);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') throw new PathRejectedError('missing', 'No such file.');
      throw e;
    }
    if (stats.isSymbolicLink()) throw new PathRejectedError('symlink', 'Symbolic links are not followed.');
  }
  if (!stats) throw new PathRejectedError('invalid', 'Path is empty.');
  const [realRoot, realTarget] = await Promise.all([realpath(rootAbs), realpath(current)]);
  if (!isInside(realRoot, realTarget)) throw new PathRejectedError('outside', 'Path escapes the repository.');
  return { abs: current, stats };
}
