import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  buildStructure,
  enclosingFunction,
  extractFunctions,
  extractImports,
  initCodeAnalysis,
  layerOf,
  packageOf,
  resolveImport,
  sideEffectsOf,
} from '../../server/engine/parse';
import { loadFixture } from '../../server/engine/source';
import type { SourceFile } from '../../server/engine/source';

const ts = (p: string, text: string, isTest = false): SourceFile => ({
  path: p,
  text,
  language: p.endsWith('.py') ? 'Python' : 'TypeScript',
  isTest,
});

describe('parse.ts compatibility layer', () => {
  it('extractFunctions returns functions AND class methods with exact ranges, in line order', () => {
    const f = ts(
      'a.ts',
      'export async function f(a: { id: string }[]): Promise<{ ok: boolean }> {\n  return { ok: true };\n}\nclass K {\n  m() {\n    return 1;\n  }\n}\n',
    );
    expect(extractFunctions(f)).toEqual([
      { name: 'f', lines: [1, 3], async: true, exported: true },
      { name: 'm', lines: [5, 7], async: false, exported: false },
    ]);
  });

  it('extractImports keeps the {spec,names,line} shape and includes local alias names', () => {
    const f = ts(
      'a.ts',
      `import def, { a, b as c } from './x';\nimport * as ns from './y';\nimport './z';\nconst q = require('w');\nimport(name);\n`,
    );
    expect(extractImports(f)).toEqual([
      { spec: './x', names: ['def', 'a', 'b', 'c'], line: 1 },
      { spec: './y', names: ['ns'], line: 2 },
      { spec: './z', names: [], line: 3 },
      { spec: 'w', names: ['q'], line: 4 },
    ]);
  });

  it('packageOf, resolveImport, enclosingFunction, layerOf and sideEffectsOf behave as before', () => {
    expect(packageOf('@scope/pkg/deep', 'TypeScript')).toBe('@scope/pkg');
    expect(packageOf('node:fs', 'TypeScript')).toBe('fs');
    expect(packageOf('./x', 'TypeScript')).toBeNull();
    expect(packageOf('@/lib/x', 'TypeScript')).toBeNull();
    expect(packageOf('os.path', 'Python')).toBe('os');
    expect(resolveImport('src/a.ts', './b', 'TypeScript', new Set(['src/b.ts']))).toBe('src/b.ts');
    expect(resolveImport('a.py', 'pkg.mod', 'Python', new Set(['pkg/mod.py']))).toBe('pkg/mod.py');
    const fns = extractFunctions(ts('a.ts', 'function outer() {\n  const inner = () => {\n    return 1;\n  };\n}\n'));
    expect(enclosingFunction(fns, 3)?.name).toBe('inner');
    expect(enclosingFunction(fns, 99)).toBeNull();
    expect(layerOf(ts('app/api/x.ts', ''), [], false)).toBe('interface');
    expect(layerOf(ts('lib/x.ts', ''), [], true)).toBe('ai');
    expect(sideEffectsOf(ts('a.ts', 'fetch(url)'), ['pg', 'openai'])).toEqual(expect.arrayContaining(['database', 'llm', 'network']));
  });

  it('buildStructure is synchronous and returns nodes, deduped edges, imports, functions and packages', () => {
    const files = [
      ts('src/a.ts', `import { b } from './b';\nimport type { T } from './b';\nimport axios from 'axios';\nexport const a = () => b();\n`),
      ts('src/b.ts', `import { a } from './a';\nexport function b() {}\nexport type T = number;\n`),
      ts('src/a.test.ts', `import { a } from './a';`, true),
    ];
    const s = buildStructure(files);
    expect(s.nodes.map(n => n.id)).toEqual(['src/a.ts', 'src/b.ts']); // tests are not nodes
    expect(s.edges.map(e => `${e.from}>${e.to}`)).toEqual(['src/a.ts>src/b.ts', 'src/b.ts>src/a.ts']); // one edge per pair, none from tests
    expect(s.edges[0]).toMatchObject({ type: 'imports', certainty: 'resolved', typeOnly: false, kind: 'import', line: 1 });
    expect(s.packages.get('src/a.ts')).toEqual(['axios']);
    expect(s.functions.get('src/b.ts')?.map(f => f.name)).toEqual(['b']);
    expect(s.imports.get('src/a.ts')?.map(i => i.spec)).toEqual(['./b', './b', 'axios']);
    // new optional node fields
    expect(s.nodes[0]).toMatchObject({ parser: 'typescript-ast', inCycle: true });
  });

  it('marks type-only-only edges and leaves non-cyclic nodes inCycle=false', () => {
    const s = buildStructure([ts('a.ts', `import type { B } from './b';`), ts('b.ts', 'export type B = 1;')]);
    expect(s.edges).toEqual([
      { from: 'a.ts', to: 'b.ts', type: 'imports', certainty: 'resolved', kind: 'import', typeOnly: true, line: 1 },
    ]);
    expect(s.nodes.every(n => n.inCycle === false)).toBe(true);
  });

  it('uses tsconfig paths when config files are passed (optional second argument)', () => {
    const files = [ts('src/a.ts', `import { x } from '@lib/x';`), ts('src/lib/x.ts', 'export const x = 1;')];
    expect(buildStructure(files).edges).toEqual([]);
    const withCfg = buildStructure(files, [{ path: 'tsconfig.json', text: '{"compilerOptions":{"paths":{"@lib/*":["src/lib/*"]}}}' }]);
    expect(withCfg.edges.map(e => `${e.from}>${e.to}`)).toEqual(['src/a.ts>src/lib/x.ts']);
  });

  it('Python before init: heuristic parser, nodes marked; after init: tree-sitter', async () => {
    const py = [
      ts('app/main.py', 'from .util import helper\nimport os\n\nasync def run():\n    helper()\n'),
      ts('app/util.py', 'def helper():\n    pass\n'),
    ];
    const before = buildStructure(py);
    expect(before.nodes.every(n => n.parser === 'heuristic' || n.parser === 'tree-sitter')).toBe(true);
    expect(before.edges.map(e => e.to)).toEqual(['app/util.py']);
    await initCodeAnalysis();
    const after = buildStructure(py);
    expect(after.nodes.map(n => n.parser)).toEqual(['tree-sitter', 'tree-sitter']);
    expect(after.edges).toEqual(before.edges.map(e => ({ ...e })));
    expect(after.functions.get('app/main.py')).toEqual([{ name: 'run', lines: [4, 5], async: true, exported: true }]);
  });
});

describe('existing fixtures: at least the functions the regex parser found, same import graph', () => {
  // Baselines measured with the previous regex parser (git HEAD~) on the same fixture directories.
  const baseline: Record<string, { functions: number; edges: number }> = {
    helpdesk: { functions: 21, edges: 25 },
    'fastapi-support': { functions: 8, edges: 3 },
    'nextjs-chat': { functions: 4, edges: 2 },
  };
  beforeAll(async () => {
    await initCodeAnalysis();
  });
  for (const [name, want] of Object.entries(baseline)) {
    it(name, async () => {
      const src = await loadFixture(path.resolve('fixtures', name), { maxFiles: 20000, maxMb: 500 });
      const s = buildStructure(src.files);
      const total = [...s.functions.values()].reduce((n, f) => n + f.length, 0);
      expect(total).toBeGreaterThanOrEqual(want.functions);
      expect(s.edges).toHaveLength(want.edges);
      expect(s.edges.every(e => e.certainty === 'resolved')).toBe(true);
    });
  }
});
