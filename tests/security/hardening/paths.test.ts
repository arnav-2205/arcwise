import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PathRejectedError, resolveInside, safeSegments } from '../../../server/security/paths';

let root: string;
let outside: string;

beforeAll(async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'arcwise-paths-'));
  root = path.join(base, 'root');
  outside = path.join(base, 'outside');
  await mkdir(path.join(root, 'prompts'), { recursive: true });
  await mkdir(outside);
  await writeFile(path.join(root, 'prompts', 'a.md'), 'hello');
  await writeFile(path.join(outside, 'secret.txt'), 'TOP SECRET');
});
afterAll(async () => {
  await rm(path.dirname(root), { recursive: true, force: true });
});

const reason = async (rel: string) => {
  try {
    await resolveInside(root, rel);
    return 'ok';
  } catch (e) {
    return e instanceof PathRejectedError ? e.reason : `other:${String(e)}`;
  }
};

describe('resolveInside', () => {
  it('resolves a normal nested file', async () => {
    const r = await resolveInside(root, 'prompts/a.md');
    expect(r.abs).toBe(path.join(root, 'prompts', 'a.md'));
    expect(r.stats.isFile()).toBe(true);
  });

  it('tolerates "./" and duplicate slashes', async () => {
    expect(await reason('./prompts//a.md')).toBe('ok');
  });

  it.each([
    ['parent traversal', '../outside/secret.txt'],
    ['nested traversal', 'prompts/../../outside/secret.txt'],
    ['absolute posix', '/etc/passwd'],
    ['drive letter', 'C:/Windows/win.ini'],
    ['drive-relative', 'C:win.ini'],
    ['backslash traversal', '..\\outside\\secret.txt'],
    ['backslash absolute', '\\Windows\\win.ini'],
    ['NUL byte', 'prompts/a.md\u0000.png'],
    ['newline', 'prompts/a.md\n'],
    ['NTFS stream', 'prompts/a.md:stream'],
    ['dots and spaces alias', '.. /outside/secret.txt'],
    ['triple dot alias', '.../x'],
    ['empty', ''],
    ['only dot', '.'],
    ['overlong', 'a/'.repeat(600)],
  ])('rejects %s as invalid', async (_n, rel) => {
    expect(await reason(rel)).toBe('invalid');
  });

  it('reports a missing file distinctly', async () => {
    expect(await reason('prompts/none.md')).toBe('missing');
    expect(await reason('nodir/none.md')).toBe('missing');
  });

  it('refuses a symlinked file and a symlinked directory component (skipped where the OS forbids symlinks)', async ctx => {
    try {
      await symlink(path.join(outside, 'secret.txt'), path.join(root, 'prompts', 'link.md'));
      await symlink(outside, path.join(root, 'linkdir'), 'dir');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EPERM')
        return ctx.skip(true, 'This OS refuses to create symlinks without privilege (EPERM); runs on Linux CI.');
      throw e;
    }
    expect(await reason('prompts/link.md')).toBe('symlink');
    expect(await reason('linkdir/secret.txt')).toBe('symlink');
  });
});

describe('safeSegments', () => {
  it('normalises and returns segments', () => {
    expect(safeSegments('a//b/./c')).toEqual(['a', 'b', 'c']);
  });
  it('rejects non-strings', () => {
    expect(() => safeSegments(undefined)).toThrow(PathRejectedError);
    expect(() => safeSegments(5)).toThrow(PathRejectedError);
  });
});
