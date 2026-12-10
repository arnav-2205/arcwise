import { describe, expect, it } from 'vitest';
import { analyzeFiles } from '../../server/engine/analysis/analyze';
import { createResolver, probeJsFile, resolveImportLegacy } from '../../server/engine/analysis/resolve';
import type { CodeAnalysisResult } from '../../server/contracts/analysis';
import { loadFixture, repo } from './helpers';

/** The edge produced by `from` for `specifier` (first match). */
function edge(result: CodeAnalysisResult, from: string, specifier: string) {
  const e = result.edges.find(x => x.from === from && x.specifier === specifier);
  if (!e) throw new Error(`no edge ${from} -> ${specifier}`);
  return e;
}

function importFrom(files: Record<string, string>, from: string, specifier: string) {
  return edge(analyzeFiles(repo(files)), from, specifier);
}

describe('relative resolution', () => {
  const files = {
    'src/a.ts': '',
    'src/b/index.tsx': '',
    'src/c.js': '',
    'src/d.ts': '',
    'src/e.mts': '',
    'src/main.ts': '',
    'lib/deep/x.ts': '',
  };
  const table: [string, string, string | null, string][] = [
    ['extension probing', './a', 'src/a.ts', 'resolved'],
    ['directory index', './b', 'src/b/index.tsx', 'resolved'],
    ['explicit extension', './c.js', 'src/c.js', 'resolved'],
    ['ESM convention: .js specifier maps to the .ts source', './d.js', 'src/d.ts', 'resolved'],
    ['.mjs specifier maps to .mts', './e.mjs', 'src/e.mts', 'resolved'],
    ['parent directory', '../lib/deep/x', 'lib/deep/x.ts', 'resolved'],
    ['missing target is unresolved, not external', './nope', null, 'unresolved'],
    ['escaping the repository root is unresolved', '../../../etc/x', null, 'unresolved'],
  ];
  it.each(table)('%s', (_name, spec, to, certainty) => {
    const e = importFrom({ ...files, 'src/main.ts': `import x from '${spec}';` }, 'src/main.ts', spec);
    expect([e.to, e.certainty, e.external]).toEqual([to, certainty, null]);
  });

  it('does not create edges for asset imports (css, json, images)', () => {
    const r = analyzeFiles(repo({ 'a.ts': `import './x.css';\nimport d from './data.json';\nimport logo from './logo.svg';` }));
    expect(r.edges).toEqual([]);
  });

  it('never resolves a non-literal dynamic import', () => {
    const r = analyzeFiles(repo({ 'a.ts': `import('./' + name);`, 'b.ts': '' }));
    expect(r.edges).toEqual([]);
    expect(r.files[0].imports[0].literal).toBe(false);
  });
});

describe('externals and builtins', () => {
  const table: [string, string][] = [
    ['react', 'react'],
    ['react-dom/client', 'react-dom'],
    ['@scope/pkg', '@scope/pkg'],
    ['@scope/pkg/deep/path', '@scope/pkg'],
    ['node:fs', 'fs'],
    ['fs/promises', 'fs'],
    ['path', 'path'],
    ['node:test', 'test'],
  ];
  it.each(table)('%s -> external %s with certainty resolved', (spec, name) => {
    const e = importFrom({ 'a.ts': `import x from '${spec}';` }, 'a.ts', spec);
    expect([e.to, e.external, e.certainty]).toEqual([null, name, 'resolved']);
  });

  it('counts external package usage by distinct importing files', () => {
    const r = analyzeFiles(repo({ 'a.ts': `import 'x';\nimport 'x';`, 'b.ts': `import 'x';\nimport 'y';` }));
    expect(r.externalPackages).toEqual([
      { name: 'x', usedBy: 2 },
      { name: 'y', usedBy: 1 },
    ]);
  });
});

describe('tsconfig / jsconfig', () => {
  it('maps wildcard paths', () => {
    const e = importFrom(
      { 'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["src/*"]}}}', 'src/lib/x.ts': '', 'src/app.ts': `import x from '@/lib/x';` },
      'src/app.ts',
      '@/lib/x',
    );
    expect([e.to, e.certainty]).toEqual(['src/lib/x.ts', 'resolved']);
  });

  it('reads configs with comments and trailing commas', () => {
    const cfg = `{\n // comment\n "compilerOptions": { /* c */ "paths": { "~/*": ["./src/*",], }, },\n}`;
    const e = importFrom({ 'tsconfig.json': cfg, 'src/x.ts': '', 'main.ts': `import x from '~/x';` }, 'main.ts', '~/x');
    expect(e.to).toBe('src/x.ts');
  });

  it('exact (non-wildcard) paths and longest-prefix wins', () => {
    const cfg = '{"compilerOptions":{"paths":{"@a":["src/a-entry.ts"],"@lib/*":["src/lib/*"],"@lib/special/*":["src/special/*"]}}}';
    const files = {
      'tsconfig.json': cfg,
      'src/a-entry.ts': '',
      'src/lib/x.ts': '',
      'src/special/x.ts': '',
      'main.ts': `import '@a';\nimport '@lib/x';\nimport '@lib/special/x';`,
    };
    const r = analyzeFiles(repo(files));
    expect(edge(r, 'main.ts', '@a').to).toBe('src/a-entry.ts');
    expect(edge(r, 'main.ts', '@lib/x').to).toBe('src/lib/x.ts');
    expect(edge(r, 'main.ts', '@lib/special/x').to).toBe('src/special/x.ts');
  });

  it('marks an alias with several existing targets as heuristic (first target wins)', () => {
    const cfg = '{"compilerOptions":{"paths":{"@x/*":["a/*","b/*"]}}}';
    const e = importFrom({ 'tsconfig.json': cfg, 'a/m.ts': '', 'b/m.ts': '', 'main.ts': `import '@x/m';` }, 'main.ts', '@x/m');
    expect([e.to, e.certainty]).toEqual(['a/m.ts', 'heuristic']);
  });

  it('falls through multiple targets to the one that exists, as resolved', () => {
    const cfg = '{"compilerOptions":{"paths":{"@x/*":["a/*","b/*"]}}}';
    const e = importFrom({ 'tsconfig.json': cfg, 'b/m.ts': '', 'main.ts': `import '@x/m';` }, 'main.ts', '@x/m');
    expect([e.to, e.certainty]).toEqual(['b/m.ts', 'resolved']);
  });

  it('an alias that matches but has no file is unresolved (internal-looking), not external', () => {
    const e = importFrom(
      { 'tsconfig.json': '{"compilerOptions":{"paths":{"@app/*":["src/*"]}}}', 'main.ts': `import '@app/missing';` },
      'main.ts',
      '@app/missing',
    );
    expect([e.to, e.certainty, e.external]).toEqual([null, 'unresolved', null]);
  });

  it('baseUrl resolves bare imports; real packages stay external', () => {
    const files = {
      'tsconfig.json': '{"compilerOptions":{"baseUrl":"src"}}',
      'src/utils/x.ts': '',
      'main.ts': `import 'utils/x';\nimport 'lodash';`,
    };
    const r = analyzeFiles(repo(files));
    expect(edge(r, 'main.ts', 'utils/x')).toMatchObject({ to: 'src/utils/x.ts', certainty: 'resolved' });
    expect(edge(r, 'main.ts', 'lodash')).toMatchObject({ to: null, external: 'lodash' });
  });

  it('follows extends chains (with the baseUrl of the config that defines it)', () => {
    const files = {
      'base/tsconfig.base.json': '{"compilerOptions":{"baseUrl":"..","paths":{"@c/*":["common/*"]}}}',
      'pkg/tsconfig.json': '{"extends":"../base/tsconfig.base"}',
      'common/x.ts': '',
      'pkg/src/a.ts': `import '@c/x';`,
    };
    expect(importFrom(files, 'pkg/src/a.ts', '@c/x').to).toBe('common/x.ts');
  });

  it('uses the nearest config per file (monorepo packages each use their own)', () => {
    const files = {
      'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["root-src/*"]}}}',
      'root-src/x.ts': '',
      'pkgA/tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["src/*"]}}}',
      'pkgA/src/x.ts': '',
      'pkgA/src/a.ts': `import '@/x';`,
      'pkgB/src/b.ts': `import '@/x';`,
      'pkgB/tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["lib/*"]}}}',
      'pkgB/lib/x.ts': '',
    };
    const r = analyzeFiles(repo(files));
    expect(edge(r, 'pkgA/src/a.ts', '@/x').to).toBe('pkgA/src/x.ts');
    expect(edge(r, 'pkgB/src/b.ts', '@/x').to).toBe('pkgB/lib/x.ts');
  });

  it('supports jsconfig.json', () => {
    const e = importFrom(
      { 'jsconfig.json': '{"compilerOptions":{"baseUrl":"."}}', 'components/a.js': '', 'main.js': `import 'components/a';` },
      'main.js',
      'components/a',
    );
    expect(e.to).toBe('components/a.js');
  });

  it('without a config, "@/x" falls back to the root or src/ as a HEURISTIC and unresolved when absent', () => {
    const r = analyzeFiles(repo({ 'src/lib/x.ts': '', 'main.ts': `import '@/lib/x';\nimport '@/lib/missing';` }));
    expect(edge(r, 'main.ts', '@/lib/x')).toMatchObject({ to: 'src/lib/x.ts', certainty: 'heuristic' });
    expect(edge(r, 'main.ts', '@/lib/missing')).toMatchObject({ to: null, certainty: 'unresolved' });
  });
});

describe('monorepo workspaces (fixtures/analysis/monorepo-ts)', () => {
  const result = analyzeFiles(loadFixture('monorepo-ts'));

  it('detects workspace packages from package.json workspaces globs', () => {
    expect(result.workspaces).toEqual([
      { name: '@acme/core', dir: 'packages/core' },
      { name: '@acme/ui', dir: 'packages/ui' },
    ]);
  });

  it('does not analyse config files as code', () => {
    expect(result.files.map(f => f.path)).not.toContain('package.json');
    expect(result.files.every(f => f.path.endsWith('.ts') || f.path.endsWith('.tsx'))).toBe(true);
  });

  it('@scope/pkg resolves through "exports", mapping dist output back to src as a heuristic', () => {
    const e = edge(result, 'packages/ui/src/index.tsx', '@acme/core');
    expect([e.to, e.certainty]).toEqual(['packages/core/src/index.ts', 'heuristic']);
  });

  it('@scope/pkg/sub resolves through an exports subpath pointing at a real source file', () => {
    const e = edge(result, 'apps/web/src/main.ts', '@acme/core/util');
    expect([e.to, e.certainty]).toEqual(['packages/core/src/util.ts', 'resolved']);
  });

  it('uses the "source" entry point when present', () => {
    expect(edge(result, 'apps/web/src/main.ts', '@acme/ui')).toMatchObject({ to: 'packages/ui/src/index.tsx', certainty: 'resolved' });
  });

  it('applies the nearest tsconfig (extends base, own paths)', () => {
    expect(edge(result, 'apps/web/src/main.ts', '@/lib/helper')).toMatchObject({ to: 'apps/web/src/lib/helper.ts', certainty: 'resolved' });
  });

  it('.js specifier, dynamic import and externals', () => {
    expect(edge(result, 'packages/core/src/logger.ts', './util.js').to).toBe('packages/core/src/util.ts');
    expect(edge(result, 'apps/web/src/main.ts', './lib/helper')).toMatchObject({
      kind: 'dynamic-import',
      to: 'apps/web/src/lib/helper.ts',
    });
    expect(edge(result, 'apps/web/src/main.ts', 'axios')).toMatchObject({ external: 'axios', to: null });
    expect(edge(result, 'packages/core/src/util.ts', 'node:fs')).toMatchObject({ external: 'fs' });
  });

  it('re-exports become export-from edges (barrel)', () => {
    const barrel = result.edges.filter(e => e.from === 'packages/core/src/index.ts');
    expect(barrel.map(e => [e.specifier, e.kind, e.typeOnly])).toEqual([
      ['./util', 'export-from', false],
      ['./logger', 'export-from', false],
      ['./config', 'export-from', true],
    ]);
  });

  it('child-config paths replace inherited ones (TypeScript semantics)', () => {
    const files = loadFixture('monorepo-ts');
    files.push({ path: 'apps/web/src/extra.ts', text: `import { slug } from '@legacy/util';` });
    // base config is extended by apps/web/tsconfig.json but its own "paths" replaces the base ones (TypeScript semantics)
    const r = analyzeFiles(files);
    expect(edge(r, 'apps/web/src/extra.ts', '@legacy/util')).toMatchObject({ to: null, certainty: 'resolved', external: '@legacy/util' });
  });
});

describe('workspace resolution details', () => {
  it('supports pnpm-workspace.yaml and exports condition objects', () => {
    const files = {
      'pnpm-workspace.yaml': `packages:\n  - 'libs/*'\n  - '!libs/ignored'\n`,
      'libs/a/package.json': '{"name":"@w/a","exports":{".":{"import":"./src/main.ts"}}}',
      'libs/a/src/main.ts': '',
      'libs/ignored/package.json': '{"name":"@w/ignored","main":"index.js"}',
      'libs/ignored/index.ts': '',
      'app.ts': `import '@w/a';\nimport '@w/ignored';`,
    };
    const r = analyzeFiles(repo(files));
    expect(edge(r, 'app.ts', '@w/a')).toMatchObject({ to: 'libs/a/src/main.ts', certainty: 'resolved' });
    expect(edge(r, 'app.ts', '@w/ignored')).toMatchObject({ to: null, external: '@w/ignored' });
    expect(r.workspaces.map(w => w.name)).toEqual(['@w/a']);
  });

  it('workspaces as {packages: [...]} and subpath files without an exports map', () => {
    const files = {
      'package.json': '{"workspaces":{"packages":["pk/*"]}}',
      'pk/x/package.json': '{"name":"x-lib","main":"./lib/index.js"}',
      'pk/x/src/index.ts': '',
      'pk/x/src/extra.ts': '',
      'pk/x/helpers.ts': '',
      'app.ts': `import 'x-lib';\nimport 'x-lib/helpers';\nimport 'x-lib/extra';`,
    };
    const r = analyzeFiles(repo(files));
    expect(edge(r, 'app.ts', 'x-lib')).toMatchObject({ to: 'pk/x/src/index.ts', certainty: 'heuristic' }); // lib/ -> src/ mapping
    expect(edge(r, 'app.ts', 'x-lib/helpers')).toMatchObject({ to: 'pk/x/helpers.ts', certainty: 'resolved' });
    expect(edge(r, 'app.ts', 'x-lib/extra')).toMatchObject({ to: 'pk/x/src/extra.ts', certainty: 'heuristic' });
  });

  it('a workspace package whose entry cannot be found is unresolved, never external', () => {
    const files = { 'package.json': '{"workspaces":["p/*"]}', 'p/a/package.json': '{"name":"ghost"}', 'app.ts': `import 'ghost';` };
    expect(importFrom(files, 'app.ts', 'ghost')).toMatchObject({ to: null, certainty: 'unresolved', external: null });
  });
});

describe('low-level helpers', () => {
  it('probeJsFile order: exact, .js->.ts, extensions, index', () => {
    const set = new Set(['a.ts', 'a/index.ts', 'b.tsx', 'c/index.js']);
    const has = (p: string): boolean => set.has(p);
    expect([
      probeJsFile('a', has),
      probeJsFile('a.js', has),
      probeJsFile('b', has),
      probeJsFile('c', has),
      probeJsFile('zzz', has),
    ]).toEqual(['a.ts', 'a.ts', 'b.tsx', 'c/index.js', null]);
  });

  it('createResolver.resolve works directly and returns [] for assets', () => {
    const r = createResolver({ files: ['a.ts', 'b.ts'], configs: new Map() });
    expect(r.resolve('a.ts', { specifier: './b', names: [], kind: 'import', language: 'typescript' })).toEqual([
      { to: 'b.ts', certainty: 'resolved', external: null },
    ]);
    expect(r.resolve('a.ts', { specifier: './s.css', names: [], kind: 'import', language: 'typescript' })).toEqual([]);
  });

  it('legacy resolver keeps the old behaviour', () => {
    const known = new Set(['src/a.ts', 'src/lib/x.ts', 'pkg/__init__.py', 'pkg/m.py']);
    expect(resolveImportLegacy('src/a.ts', './lib/x', 'TypeScript', known)).toBe('src/lib/x.ts');
    expect(resolveImportLegacy('main.ts', '@/lib/x', 'TypeScript', known)).toBe('src/lib/x.ts');
    expect(resolveImportLegacy('main.ts', 'react', 'TypeScript', known)).toBeNull();
    expect(resolveImportLegacy('pkg/other.py', '.m', 'Python', known)).toBe('pkg/m.py');
    expect(resolveImportLegacy('main.py', 'pkg', 'Python', known)).toBe('pkg/__init__.py');
  });
});
