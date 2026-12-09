import { describe, expect, it, vi } from 'vitest';

// Simulates a WASM runtime that cannot be loaded: initialisation must not throw and Python must degrade to the heuristic parser.
vi.mock('web-tree-sitter', () => {
  class Parser {
    static init(): Promise<void> {
      return Promise.reject(new Error('wasm unavailable'));
    }
  }
  return { Parser, Language: { load: () => Promise.reject(new Error('unreachable')) } };
});

import { analyzeFile, initCodeAnalysis, isTreeSitterReady } from '../../server/engine/analysis/analyze';

describe('tree-sitter initialisation failure', () => {
  it('resolves to false (never throws), stays false on repeated calls, and Python is parsed heuristically', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await initCodeAnalysis()).toBe(false);
    expect(await initCodeAnalysis()).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1); // the singleton does not retry
    expect(isTreeSitterReady()).toBe(false);
    const f = analyzeFile({ path: 'a.py', text: 'import os\nfrom .b import c\ndef f():\n    pass\n' }).facts;
    expect(f.parser).toBe('heuristic');
    expect(f.imports.map(i => i.specifier)).toEqual(['os', '.b']);
    expect(f.symbols.map(s => s.name)).toEqual(['f']);
    warn.mockRestore();
  });

  it('Python analysis works without ever calling initCodeAnalysis', () => {
    const f = analyzeFile({ path: 'b.py', text: 'import sys\n' }).facts;
    expect(f.parser).toBe('heuristic');
    expect(f.imports).toHaveLength(1);
  });
});
