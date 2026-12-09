import { beforeAll, describe, expect, it } from 'vitest';
import type { CodeAnalysisResult, FileFacts } from '../../server/contracts/analysis';
import { analyzeFile, analyzeFiles, initCodeAnalysis, isTreeSitterReady } from '../../server/engine/analysis/analyze';
import { disablePythonParserForTests } from '../../server/engine/analysis/pyTreeSitter';
import { loadFixture, repo } from './helpers';

const py = (text: string, path = 'm.py'): FileFacts => analyzeFile({ path, text }).facts;
const strip = (f: FileFacts) => f.imports.map(({ line: _l, literal: _lit, ...rest }) => rest);

function edge(result: CodeAnalysisResult, from: string, specifier: string, to?: string | null) {
  const e = result.edges.find(x => x.from === from && x.specifier === specifier && (to === undefined || x.to === to));
  if (!e) throw new Error(`no edge ${from} -> ${specifier}`);
  return e;
}

const IMPORT_SRC = [
  'import os',
  'import a.b as c, d',
  'from x import y as z, w',
  'from ..pkg import m',
  'from . import sibling',
  'from .mod import (',
  '    one,',
  '    two as deux,',
  ')',
  'from star import *',
].join('\n');

const EXPECTED_IMPORTS = [
  { specifier: 'os', names: [], kind: 'python-import', typeOnly: false },
  { specifier: 'a.b', names: [], kind: 'python-import', typeOnly: false },
  { specifier: 'd', names: [], kind: 'python-import', typeOnly: false },
  { specifier: 'x', names: ['y', 'w'], kind: 'python-from', typeOnly: false },
  { specifier: '..pkg', names: ['m'], kind: 'python-from', typeOnly: false },
  { specifier: '.', names: ['sibling'], kind: 'python-from', typeOnly: false },
  { specifier: '.mod', names: ['one', 'two'], kind: 'python-from', typeOnly: false },
  { specifier: 'star', names: ['*'], kind: 'python-from', typeOnly: false },
];

const SYMBOL_SRC = [
  'import dep', // 1
  '', // 2
  '@decorator(1)', // 3
  'async def top(a):', // 4
  '    dep.go(a)', // 5
  '    return local(a)', // 6
  '', // 7
  'def local(a):', // 8
  '    def inner():', // 9
  '        pass', // 10
  '    return a', // 11
  '', // 12
  'class K(Base):', // 13
  '    @property', // 14
  '    def prop(self):', // 15
  '        return self.x', // 16
  '', // 17
  '    async def load(self):', // 18
  '        await other.fetch()', // 19
  '', // 20
  'def _hidden():', // 21
  '    pass', // 22
].join('\n');

const EXPECTED_SYMBOLS = [
  ['top', 'function', 4, 6, true, true, undefined],
  ['local', 'function', 8, 11, false, true, undefined],
  ['inner', 'function', 9, 10, false, false, undefined],
  ['K', 'class', 13, 19, false, true, undefined],
  ['prop', 'method', 15, 16, false, false, 'K'],
  ['load', 'method', 18, 19, true, false, 'K'],
  ['_hidden', 'function', 21, 22, false, false, undefined],
];

const symbolRows = (f: FileFacts) => f.symbols.map(s => [s.name, s.kind, s.startLine, s.endLine, s.async, s.exported, s.parent]);

describe('Python with tree-sitter', () => {
  beforeAll(async () => {
    expect(await initCodeAnalysis()).toBe(true);
  });

  it('initialises once and is safe to call repeatedly', async () => {
    expect(isTreeSitterReady()).toBe(true);
    expect(await initCodeAnalysis()).toBe(true);
  });

  it('extracts every import form', () => {
    const f = py(IMPORT_SRC);
    expect(f.parser).toBe('tree-sitter');
    expect(strip(f)).toEqual(EXPECTED_IMPORTS);
    expect(f.imports.map(i => i.line)).toEqual([1, 2, 2, 3, 4, 5, 6, 10]);
    expect(f.parseErrors).toBe(0);
  });

  it('extracts functions, async defs, classes, methods, nesting and visibility', () => {
    const f = py(SYMBOL_SRC);
    expect(symbolRows(f)).toEqual(EXPECTED_SYMBOLS);
  });

  it('records calls and decorators; certainty follows the import/local rule', () => {
    const f = py(SYMBOL_SRC);
    const by = Object.fromEntries(f.calls.map(c => [c.callee, c.certainty]));
    expect(by).toMatchObject({ decorator: 'heuristic', 'dep.go': 'resolved', local: 'resolved', 'other.fetch': 'heuristic' });
    expect(f.calls.find(c => c.callee === 'dep.go')?.line).toBe(5);
  });

  it('marks imports under `if TYPE_CHECKING:` as type-only', () => {
    const f = py('from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from a import B\nelse:\n    from c import D\nfrom e import F\n');
    expect(f.imports.map(i => [i.specifier, i.typeOnly])).toEqual([
      ['typing', false],
      ['a', true],
      ['c', false],
      ['e', false],
    ]);
  });

  it('a file with syntax errors still yields partial facts and parseErrors > 0', () => {
    const f = py('import os\ndef ok():\n    return 1\ndef broken(:\n    pass\nclass After:\n    pass\n');
    expect(f.parseErrors).toBeGreaterThan(0);
    expect(f.imports.map(i => i.specifier)).toEqual(['os']);
    expect(f.symbols.map(s => s.name)).toContain('ok');
  });

  it('handles empty and comment-only files', () => {
    for (const t of ['', '# nothing\n']) {
      const f = py(t);
      expect([f.imports, f.symbols, f.calls, f.parseErrors]).toEqual([[], [], [], 0]);
    }
  });

  it('is not fooled by import-looking text in strings (docstrings)', () => {
    expect(py('"""\nimport fake\nfrom nope import x\n"""\nx = 1\n').imports).toEqual([]);
  });

  it('parses many files without leaking or failing (tree.delete after each parse)', () => {
    for (let i = 0; i < 300; i++) expect(py(`import m${i}\ndef f${i}():\n    pass\n`).symbols).toHaveLength(1);
  });
});

describe('Python heuristic fallback', () => {
  it('is used (and marked) when tree-sitter is unavailable, and produces the same facts for ordinary code', async () => {
    await initCodeAnalysis();
    const restore = disablePythonParserForTests();
    try {
      expect(isTreeSitterReady()).toBe(false);
      const f = py(IMPORT_SRC);
      expect(f.parser).toBe('heuristic');
      expect(strip(f)).toEqual(EXPECTED_IMPORTS);
      const s = py(SYMBOL_SRC);
      expect(s.parser).toBe('heuristic');
      expect(symbolRows(s)).toEqual(EXPECTED_SYMBOLS);
      expect(s.calls.every(c => c.certainty === 'heuristic')).toBe(true);
    } finally {
      restore();
    }
    expect(isTreeSitterReady()).toBe(true);
  });

  it('keeps TYPE_CHECKING imports type-only and counts parsers in the metrics', () => {
    const restore = disablePythonParserForTests();
    try {
      const r = analyzeFiles(repo({ 'a.py': 'if TYPE_CHECKING:\n    from b import B\n', 'b.py': 'class B: pass\n' }));
      expect(r.edges[0]).toMatchObject({ to: 'b.py', typeOnly: true, certainty: 'resolved' });
      expect(r.metrics.parserCounts).toMatchObject({ heuristic: 2, 'tree-sitter': 0 });
    } finally {
      restore();
    }
  });
});

describe('Python resolution (fixtures/analysis/python-pkg)', () => {
  beforeAll(async () => {
    await initCodeAnalysis();
  });
  const result = (): CodeAnalysisResult => analyzeFiles(loadFixture('python-pkg'));

  it('stdlib and third-party are external with the top-level package name', () => {
    const r = result();
    expect(edge(r, 'app/main.py', 'os')).toMatchObject({ to: null, external: 'os', certainty: 'resolved' });
    expect(edge(r, 'app/main.py', 'json')).toMatchObject({ external: 'json' });
    expect(edge(r, 'app/main.py', 'requests')).toMatchObject({ external: 'requests' });
    expect(edge(r, 'app/main.py', 'fastapi')).toMatchObject({ external: 'fastapi' });
    expect(r.externalPackages.map(p => p.name)).toEqual(
      expect.arrayContaining(['os', 'json', 'requests', 'fastapi', 'typing', '__future__']),
    );
    expect(r.externalPackages.map(p => p.name)).not.toContain('app');
  });

  it('absolute internal imports resolve from the repo root; submodule names win over the package __init__', () => {
    const r = result();
    expect(edge(r, 'app/main.py', 'app.models', 'app/models/user.py')).toMatchObject({ certainty: 'resolved', kind: 'python-from' });
    expect(edge(r, 'app/main.py', 'app.services.billing')).toMatchObject({ to: 'app/services/billing.py', certainty: 'resolved' });
  });

  it('relative levels: `.pkg.mod`, `from . import x`, `from ..pkg import mod`', () => {
    const r = result();
    expect(edge(r, 'app/main.py', '.models.user').to).toBe('app/models/user.py');
    expect(edge(r, 'app/main.py', '.')).toMatchObject({ to: 'app/config.py', certainty: 'resolved' });
    expect(edge(r, 'app/services/billing.py', '..models.user').to).toBe('app/models/user.py');
    expect(edge(r, 'app/services/billing.py', '..models', 'app/models/user.py')).toBeTruthy();
    expect(edge(r, 'app/models/__init__.py', '.user').to).toBe('app/models/user.py');
  });

  it('internal-looking imports with no target are unresolved, not external', () => {
    expect(edge(result(), 'app/services/billing.py', 'app.nonexistent_module')).toMatchObject({
      to: null,
      external: null,
      certainty: 'unresolved',
    });
  });

  it('TYPE_CHECKING imports are type-only edges', () => {
    expect(edge(result(), 'app/models/user.py', 'app.services.billing')).toMatchObject({ typeOnly: true, to: 'app/services/billing.py' });
  });

  it('absolute imports found only through a fallback layout are heuristic', () => {
    const r = analyzeFiles(
      repo({
        'backend/app/main.py': 'import utils.helpers\nfrom shared import x',
        'backend/utils/helpers.py': '',
        'backend/utils/__init__.py': '',
        'backend/shared.py': '',
      }),
    );
    expect(edge(r, 'backend/app/main.py', 'utils.helpers')).toMatchObject({ to: 'backend/utils/helpers.py', certainty: 'heuristic' });
    expect(edge(r, 'backend/app/main.py', 'shared')).toMatchObject({ to: 'backend/shared.py', certainty: 'heuristic' });
  });

  it('the package root derived from __init__.py chains is trusted (src layout)', () => {
    const r = analyzeFiles(repo({ 'src/pkg/__init__.py': '', 'src/pkg/a.py': 'from pkg import b', 'src/pkg/b.py': '' }));
    expect(edge(r, 'src/pkg/a.py', 'pkg')).toMatchObject({ to: 'src/pkg/b.py', certainty: 'resolved' });
  });

  it('a local module shadowing the stdlib is reported as heuristic, not as external', () => {
    const r = analyzeFiles(repo({ 'logging.py': '', 'main.py': 'import logging' }));
    expect(edge(r, 'main.py', 'logging')).toMatchObject({ to: 'logging.py', certainty: 'heuristic' });
  });

  it('`from . import x` inside __init__.py never creates a self edge', () => {
    const r = analyzeFiles(repo({ 'p/__init__.py': 'from . import helper\nfrom . import missing', 'p/helper.py': '' }));
    expect(r.edges.filter(e => e.to === 'p/__init__.py')).toEqual([]);
    expect(edge(r, 'p/__init__.py', '.', 'p/helper.py').certainty).toBe('resolved');
  });
});
