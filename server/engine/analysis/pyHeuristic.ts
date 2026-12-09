// Heuristic (regex + indentation) Python extractor. Used only when tree-sitter is not initialised or fails.
// Everything it produces is marked parser:'heuristic' and its calls are never 'resolved'.
import type { CallFact, ExportFact, FileFacts, ImportFact, SymbolFact } from '../../contracts/analysis';
import { countLines } from './languages';
import type { AnalyzedFile } from './types';

const FROM_IMPORT = /^([ \t]*)from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+(\([^)]*\)|[^\n]*)/gm;
const PLAIN_IMPORT = /^([ \t]*)import[ \t]+([^\n]+)/gm;
const DEF = /^([ \t]*)(async[ \t]+)?def[ \t]+([A-Za-z_]\w*)[ \t]*\(/;
const CLASS = /^([ \t]*)class[ \t]+([A-Za-z_]\w*)/;
const CALL = /(?<![\w.])([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)[ \t]*\(/g;
const KEYWORDS = new Set([
  'def',
  'class',
  'if',
  'while',
  'for',
  'return',
  'print',
  'and',
  'or',
  'not',
  'in',
  'is',
  'lambda',
  'assert',
  'elif',
  'with',
  'except',
]);

function indentOf(line: string): number {
  let n = 0;
  for (const ch of line) {
    if (ch === ' ') n++;
    else if (ch === '\t') n += 4;
    else break;
  }
  return n;
}

function stripComment(s: string): string {
  const i = s.indexOf('#');
  return i < 0 ? s : s.slice(0, i);
}

export function parsePythonHeuristic(path: string, text: string, maxCalls: number): AnalyzedFile {
  const lines = text.split('\n');
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  const lineOf = (idx: number): number => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= idx) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  // Lines inside `if TYPE_CHECKING:` blocks.
  const typeLines = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    const m = /^([ \t]*)if[ \t]+(?:typing\.)?TYPE_CHECKING[ \t]*:/.exec(lines[i]);
    if (!m) continue;
    const ind = indentOf(lines[i]);
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim() === '') continue;
      if (indentOf(lines[j]) <= ind) break;
      typeLines.add(j + 1);
    }
  }

  const imports: ImportFact[] = [];
  const localNames: string[][] = [];
  for (const m of text.matchAll(FROM_IMPORT)) {
    const line = lineOf(m.index + m[1].length);
    const body = m[3]
      .replace(/^\(|\)$/g, '')
      .split('\n')
      .map(stripComment)
      .join(' ');
    const names: string[] = [];
    const locals: string[] = [];
    for (const part of body.split(',')) {
      const t = part.trim().replace(/\\$/, '').trim();
      if (!t) continue;
      if (t === '*') {
        names.push('*');
        continue;
      }
      const [n, alias] = t.split(/\s+as\s+/);
      if (!/^[A-Za-z_]\w*$/.test(n)) continue;
      names.push(n);
      locals.push(alias?.trim() || n);
    }
    imports.push({ specifier: m[2], names, kind: 'python-from', typeOnly: typeLines.has(line), line, literal: true });
    localNames.push(locals);
  }
  for (const m of text.matchAll(PLAIN_IMPORT)) {
    const line = lineOf(m.index + m[1].length);
    for (const part of stripComment(m[2]).split(',')) {
      const [mod, alias] = part.trim().split(/\s+as\s+/);
      if (!mod || !/^[A-Za-z_][\w.]*$/.test(mod)) continue;
      imports.push({ specifier: mod, names: [], kind: 'python-import', typeOnly: typeLines.has(line), line, literal: true });
      localNames.push([alias?.trim() || mod.split('.')[0]]);
    }
  }
  const order = imports.map((_, i) => i).sort((a, b) => imports[a].line - imports[b].line);
  const sortedImports = order.map(i => imports[i]);
  const sortedLocals = order.map(i => localNames[i]);

  // Symbols: classes and defs with a scope stack driven by indentation.
  const symbols: SymbolFact[] = [];
  const exportsOut: ExportFact[] = [];
  const stack: { indent: number; kind: 'class' | 'function'; name: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === '' || l.trimStart().startsWith('#')) continue;
    const ind = indentOf(l);
    while (stack.length && ind <= stack[stack.length - 1].indent) stack.pop();
    const dm = DEF.exec(l);
    const cm = dm ? null : CLASS.exec(l);
    if (!dm && !cm) continue;
    const name = (dm ? dm[3] : cm![2]) as string;
    const ownIndent = dm ? indentOf(dm[1]) : indentOf(cm![1]);
    let end = i + 1;
    for (let j = i + 1; j < lines.length; j++) {
      const lj = lines[j];
      if (lj.trim() === '' || lj.trimStart().startsWith('#')) continue;
      if (indentOf(lj) <= ownIndent && !/^\s*[)\]]/.test(lj)) break;
      end = j + 1;
    }
    const top = stack[stack.length - 1];
    const inClass = top?.kind === 'class';
    const inFunction = stack.some(s => s.kind === 'function');
    if (dm) {
      const exported = stack.length === 0 && !name.startsWith('_');
      const sym: SymbolFact = { name, kind: inClass ? 'method' : 'function', startLine: i + 1, endLine: end, async: !!dm[2], exported };
      if (inClass) sym.parent = top.name;
      symbols.push(sym);
      if (exported) exportsOut.push({ name, kind: 'function', line: i + 1 });
      stack.push({ indent: ind, kind: 'function', name });
    } else {
      const exported = stack.length === 0 && !name.startsWith('_');
      const sym: SymbolFact = { name, kind: 'class', startLine: i + 1, endLine: end, async: false, exported };
      if (inClass) sym.parent = top.name;
      symbols.push(sym);
      if (exported) exportsOut.push({ name, kind: 'class', line: i + 1 });
      if (!inFunction) stack.push({ indent: ind, kind: 'class', name });
      else stack.push({ indent: ind, kind: 'function', name });
    }
  }

  // Calls: only a rough scan; never claimed as resolved.
  const calls: CallFact[] = [];
  for (let i = 0; i < lines.length && calls.length < maxCalls; i++) {
    const l = stripComment(lines[i]);
    if (!l.trim() || /^\s*(def|class|import|from)\b/.test(l)) continue;
    for (const m of l.matchAll(CALL)) {
      const root = m[1].split('.')[0];
      if (KEYWORDS.has(root)) continue;
      calls.push({ callee: m[1], line: i + 1, certainty: 'heuristic' });
      if (calls.length >= maxCalls) break;
    }
  }

  const facts: FileFacts = {
    path,
    language: 'python',
    parser: 'heuristic',
    loc: countLines(text),
    imports: sortedImports,
    exports: exportsOut,
    symbols,
    calls,
    parseErrors: 0,
  };
  return { facts, localNames: sortedLocals };
}
