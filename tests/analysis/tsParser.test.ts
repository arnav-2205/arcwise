import { describe, expect, it } from 'vitest';
import { analyzeFile } from '../../server/engine/analysis/analyze';

const facts = (path: string, text: string) => analyzeFile({ path, text }).facts;

describe('TypeScript/JavaScript imports', () => {
  const cases: {
    name: string;
    code: string;
    expected: { specifier: string; names: string[]; kind: string; typeOnly: boolean; literal: boolean }[];
  }[] = [
    {
      name: 'default import',
      code: `import React from 'react';`,
      expected: [{ specifier: 'react', names: ['React'], kind: 'import', typeOnly: false, literal: true }],
    },
    {
      name: 'named imports keep the imported (not local) name',
      code: `import { a, b as c } from './x';`,
      expected: [{ specifier: './x', names: ['a', 'b'], kind: 'import', typeOnly: false, literal: true }],
    },
    {
      name: 'namespace import',
      code: `import * as ns from "./ns";`,
      expected: [{ specifier: './ns', names: ['*'], kind: 'import', typeOnly: false, literal: true }],
    },
    {
      name: 'side-effect import has no names',
      code: `import './polyfill';`,
      expected: [{ specifier: './polyfill', names: [], kind: 'import', typeOnly: false, literal: true }],
    },
    {
      name: 'import type is type-only',
      code: `import type { T } from './t';`,
      expected: [{ specifier: './t', names: ['T'], kind: 'import', typeOnly: true, literal: true }],
    },
    {
      name: 'all-inline-type specifiers are type-only, mixed are not',
      code: `import { type A, type B } from './ab';\nimport { type C, d } from './cd';`,
      expected: [
        { specifier: './ab', names: ['A', 'B'], kind: 'import', typeOnly: true, literal: true },
        { specifier: './cd', names: ['C', 'd'], kind: 'import', typeOnly: false, literal: true },
      ],
    },
    {
      name: 'import x = require()',
      code: `import fs = require('fs');`,
      expected: [{ specifier: 'fs', names: ['fs'], kind: 'require', typeOnly: false, literal: true }],
    },
    {
      name: 'require anywhere, with destructuring',
      code: `const { a, b: c } = require('./cjs');\nfunction f() { return require('lazy'); }`,
      expected: [
        { specifier: './cjs', names: ['a', 'b'], kind: 'require', typeOnly: false, literal: true },
        { specifier: 'lazy', names: [], kind: 'require', typeOnly: false, literal: true },
      ],
    },
    {
      name: 'dynamic import with a literal',
      code: `const m = await import('./lazy');`,
      expected: [{ specifier: './lazy', names: [], kind: 'dynamic-import', typeOnly: false, literal: true }],
    },
    {
      name: 'dynamic import with a variable is recorded as non-literal',
      code: `const m = await import(name);`,
      expected: [{ specifier: 'name', names: [], kind: 'dynamic-import', typeOnly: false, literal: false }],
    },
    {
      name: 'require of a computed path is non-literal',
      code: `require(base + '/x');`,
      expected: [{ specifier: "base + '/x'", names: [], kind: 'require', typeOnly: false, literal: false }],
    },
    {
      name: 'export * from and export {x} from',
      code: `export * from './all';\nexport { x, y as z } from './named';\nexport type { T } from './types';\nexport * as ns from './nsr';`,
      expected: [
        { specifier: './all', names: ['*'], kind: 'export-from', typeOnly: false, literal: true },
        { specifier: './named', names: ['x', 'y'], kind: 'export-from', typeOnly: false, literal: true },
        { specifier: './types', names: ['T'], kind: 'export-from', typeOnly: true, literal: true },
        { specifier: './nsr', names: ['*'], kind: 'export-from', typeOnly: false, literal: true },
      ],
    },
  ];
  it.each(cases)('$name', ({ code, expected }) => {
    expect(facts('a.ts', code).imports.map(({ line: _line, ...rest }) => rest)).toEqual(expected);
  });

  it('reports 1-based line numbers', () => {
    const f = facts('a.ts', `// c\n\nimport a from 'a';\n\nimport b from 'b';\n`);
    expect(f.imports.map(i => i.line)).toEqual([3, 5]);
  });

  it('does not treat imports inside strings or comments as imports (what the regex parser got wrong)', () => {
    const f = facts('a.ts', "const s = \"import x from 'fake'\";\n// import y from 'nope'\nconst t = `require('tpl')`;\n");
    expect(f.imports).toEqual([]);
  });

  it('parses JSX/TSX', () => {
    const f = facts(
      'c.tsx',
      `import { Btn } from './btn';\nexport const C = () => <div onClick={() => go()}><Btn /></div>;\nfunction go() {}`,
    );
    expect(f.parseErrors).toBe(0);
    expect(f.symbols.map(s => s.name)).toEqual(['C', 'go']);
    expect(f.calls.map(c => c.callee)).toContain('go');
  });

  it('parses JSX in .js and .jsx files', () => {
    expect(facts('c.jsx', `export const A = () => <p>{x}</p>;`).parseErrors).toBe(0);
    expect(facts('c.js', `export const A = () => <p>{x}</p>;`).parseErrors).toBe(0);
  });
});

describe('exports', () => {
  const cases: { name: string; code: string; expected: [string, string][] }[] = [
    {
      name: 'declarations',
      code: `export function f() {}\nexport class K {}\nexport const v = 1;\nexport const g = () => 1;`,
      expected: [
        ['f', 'function'],
        ['K', 'class'],
        ['v', 'variable'],
        ['g', 'function'],
      ],
    },
    {
      name: 'types',
      code: `export interface I {}\nexport type T = string;\nexport enum E { A }`,
      expected: [
        ['I', 'type'],
        ['T', 'type'],
        ['E', 'variable'],
      ],
    },
    { name: 'default function', code: `export default function () {}`, expected: [['default', 'default']] },
    {
      name: 'export list refines kind from local symbols',
      code: `function f() {}\nclass K {}\nconst v = 1;\nexport { f, K as Klass, v };`,
      expected: [
        ['f', 'function'],
        ['Klass', 'class'],
        ['v', 'variable'],
      ],
    },
    {
      name: 're-exports',
      code: `export * from './a';\nexport { x } from './b';`,
      expected: [
        ['*', 're-export'],
        ['x', 're-export'],
      ],
    },
    {
      name: 'commonjs object',
      code: `function a() {}\nmodule.exports = { a, b: 2 };`,
      expected: [
        ['default', 'default'],
        ['a', 'function'],
        ['b', 'variable'],
      ],
    },
    {
      name: 'commonjs property',
      code: `exports.run = function () {};\nmodule.exports.stop = () => {};`,
      expected: [
        ['run', 'function'],
        ['stop', 'function'],
      ],
    },
    { name: 'export default expression', code: `const x = 1;\nexport default x;`, expected: [['default', 'default']] },
  ];
  it.each(cases)('$name', ({ code, expected }) => {
    expect(facts('a.ts', code).exports.map(e => [e.name, e.kind])).toEqual(expected);
  });

  it('marks locally declared symbols exported via export {} and CommonJS', () => {
    const f = facts('a.js', `function a() {}\nfunction b() {}\nmodule.exports = { a };`);
    expect(f.symbols.find(s => s.name === 'a')?.exported).toBe(true);
    expect(f.symbols.find(s => s.name === 'b')?.exported).toBe(false);
  });
});

describe('symbols', () => {
  it('finds declarations, arrow/function expressions, object members, classes and methods with exact line ranges', () => {
    const code = [
      'export async function top(a: { id: string }[]): Promise<{ ok: boolean }> {', // 1
      '  return { ok: true };', // 2
      '}', // 3
      'const arrow = async (x: number) => {', // 4
      '  return x;', // 5
      '};', // 6
      'export const fe = function named() {};', // 7
      'const obj = {', // 8
      '  run: () => 1,', // 9
      '  stop() {},', // 10
      '};', // 11
      'export class Svc {', // 12
      '  static create() {}', // 13
      '  async load() {', // 14
      '    return 1;', // 15
      '  }', // 16
      '  handler = () => {};', // 17
      '  constructor() {}', // 18
      '}', // 19
    ].join('\n');
    const syms = facts('a.ts', code).symbols.map(s => [s.name, s.kind, s.startLine, s.endLine, s.async, s.exported, s.parent]);
    expect(syms).toEqual([
      ['top', 'function', 1, 3, true, true, undefined],
      ['arrow', 'function', 4, 6, true, false, undefined],
      ['fe', 'function', 7, 7, false, true, undefined],
      ['run', 'function', 9, 9, false, false, undefined],
      ['stop', 'function', 10, 10, false, false, undefined],
      ['Svc', 'class', 12, 19, false, true, undefined],
      ['create', 'method', 13, 13, false, false, 'Svc'],
      ['load', 'method', 14, 16, true, false, 'Svc'],
      ['handler', 'method', 17, 17, false, false, 'Svc'],
      ['constructor', 'method', 18, 18, false, false, 'Svc'],
    ]);
  });

  it('is not confused by braces inside strings, templates and regex literals', () => {
    const code = 'function f() {\n  const s = "}{";\n  const t = `${"}"}}`;\n  return /}/.test(s);\n}\nfunction g() {}\n';
    const syms = facts('a.ts', code).symbols;
    expect(syms.map(s => [s.name, s.startLine, s.endLine])).toEqual([
      ['f', 1, 5],
      ['g', 6, 6],
    ]);
  });

  it('skips overload signatures without a body', () => {
    const f = facts(
      'a.ts',
      `export function f(a: string): string;\nexport function f(a: number): number;\nexport function f(a: any) { return a; }`,
    );
    expect(f.symbols).toHaveLength(1);
    expect(f.symbols[0].startLine).toBe(3);
  });
});

describe('calls and certainty', () => {
  it("is 'resolved' only for imported bindings and local top-level symbols", () => {
    const code = `import { dep } from './dep';\nimport * as ns from './ns';\nfunction local() {}\nconst top = () => 1;\nfunction main() {\n  dep();\n  ns.run();\n  local();\n  top();\n  unknown();\n  this.x();\n  obj.method();\n  new Thing();\n}\n`;
    const byCallee = Object.fromEntries(facts('a.ts', code).calls.map(c => [c.callee, c.certainty]));
    expect(byCallee).toMatchObject({
      dep: 'resolved',
      'ns.run': 'resolved',
      local: 'resolved',
      top: 'resolved',
      unknown: 'heuristic',
      'this.x': 'heuristic',
      'obj.method': 'heuristic',
      Thing: 'heuristic',
    });
  });

  it('records the call line and does not record import()/require() as calls', () => {
    const f = facts('a.ts', `const a = require('x');\n\nfoo();\nimport('y');`);
    expect(f.calls).toEqual([{ callee: 'foo', line: 3, certainty: 'heuristic' }]);
  });

  it('caps the number of calls per file', () => {
    const code = Array.from({ length: 50 }, (_, i) => `f${i}();`).join('\n');
    const r = analyzeFile({ path: 'a.ts', text: code }, { maxCallsPerFile: 10 });
    expect(r.facts.calls).toHaveLength(10);
  });
});

describe('robustness', () => {
  it('a file with syntax errors still yields partial facts and parseErrors > 0', () => {
    const f = facts(
      'a.ts',
      `import a from './a';\nfunction ok() { return 1; }\nfunction broken( {\nconst = ;\nexport function after() {}\n`,
    );
    expect(f.parseErrors).toBeGreaterThan(0);
    expect(f.imports.map(i => i.specifier)).toEqual(['./a']);
    expect(f.symbols.map(s => s.name)).toContain('ok');
    expect(f.skipped).toBeUndefined();
  });

  it('clean files report parseErrors 0', () => {
    expect(facts('a.ts', 'export const x = 1;').parseErrors).toBe(0);
  });

  it('handles an empty file and a comments-only file', () => {
    for (const text of ['', '// nothing\n/* still nothing */\n']) {
      const f = facts('a.ts', text);
      expect([f.imports, f.exports, f.symbols, f.calls]).toEqual([[], [], [], []]);
      expect(f.parseErrors).toBe(0);
      expect(f.parser).toBe('typescript-ast');
    }
    expect(facts('a.ts', '').loc).toBe(0);
  });

  it('marks binary, huge and unsupported files as skipped without parsing them', () => {
    expect(facts('a.ts', 'abc\u0000def').skipped).toBe('binary');
    expect(analyzeFile({ path: 'a.ts', text: 'x'.repeat(50) }, { maxFileChars: 10 }).facts.skipped).toBe('too-large');
    const md = facts('README.md', '# hi');
    expect(md.skipped).toBe('unsupported-language');
    expect(md.language).toBe('unsupported');
    expect(md.parser).toBe('none');
  });

  it('survives pathologically deep nesting without throwing', () => {
    const code = `const x = ${'['.repeat(5000)}1${']'.repeat(5000)};\nexport function after() {}`;
    expect(() => facts('deep.ts', code)).not.toThrow();
  });

  it('picks the language from the extension', () => {
    expect(facts('a.mts', 'export const a = 1;').language).toBe('typescript');
    expect(facts('a.cjs', 'module.exports = 1;').language).toBe('javascript');
    expect(facts('a.mjs', 'export const a = 1;').language).toBe('javascript');
  });
});
