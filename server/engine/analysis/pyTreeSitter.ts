// Python analysis with web-tree-sitter (WASM). `initPythonParser()` loads the grammar once; parsing is then synchronous.
// web-tree-sitter is pinned to 0.25.10: the prebuilt grammars in tree-sitter-wasms are ABI-incompatible with 0.26+.
import { createRequire } from 'node:module';
import { Language, Parser, type Node as TsNode } from 'web-tree-sitter';
import type { CallFact, Certainty, ExportFact, FileFacts, ImportFact, SymbolFact } from '../../contracts/analysis';
import { countLines } from './languages';
import type { AnalyzedFile } from './types';

const MAX_DEPTH = 400;

let parser: Parser | null = null;
let initPromise: Promise<boolean> | null = null;

/** Loads the WASM runtime and the Python grammar once. Resolves to false (never throws) when that is impossible. */
export function initPythonParser(): Promise<boolean> {
  if (!initPromise) {
    initPromise = (async (): Promise<boolean> => {
      try {
        const require = createRequire(import.meta.url);
        await Parser.init();
        const lang = await Language.load(require.resolve('tree-sitter-wasms/out/tree-sitter-python.wasm'));
        const p = new Parser();
        p.setLanguage(lang);
        parser = p;
        return true;
      } catch (err) {
        // Degrade gracefully: callers fall back to the heuristic parser and mark the result accordingly.
        console.warn(
          `[analysis] tree-sitter initialisation failed, using the heuristic Python parser: ${err instanceof Error ? err.message : String(err)}`,
        );
        parser = null;
        return false;
      }
    })();
  }
  return initPromise;
}

export function pythonParserReady(): boolean {
  return parser !== null;
}

/** Test hook: forget the parser so the heuristic path can be exercised. */
export function disablePythonParserForTests(): () => void {
  const saved = parser;
  parser = null;
  return () => {
    parser = saved;
  };
}

function dotted(n: TsNode): string {
  return n.text.replace(/\s+/g, '');
}

function calleeText(n: TsNode | null): string | null {
  if (!n) return null;
  if (n.type === 'identifier') return n.text;
  if (n.type === 'attribute') {
    const obj = calleeText(n.childForFieldName('object'));
    const attr = n.childForFieldName('attribute');
    return obj && attr ? `${obj}.${attr.text}` : null;
  }
  if (n.type === 'call') {
    const inner = calleeText(n.childForFieldName('function'));
    return inner ? `${inner}()` : null;
  }
  return null;
}

interface Ctx {
  cls?: string;
  inFunction: boolean;
  typeChecking: boolean;
}

/** Parses Python source; returns null when the parser is not initialised or fails. */
export function parsePythonTreeSitter(path: string, text: string, maxCalls: number): AnalyzedFile | null {
  if (!parser) return null;
  let tree;
  try {
    tree = parser.parse(text);
  } catch (err) {
    console.warn(`[analysis] tree-sitter failed on ${path}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  if (!tree) return null;
  try {
    const imports: ImportFact[] = [];
    const localNames: string[][] = [];
    const exportsOut: ExportFact[] = [];
    const symbols: SymbolFact[] = [];
    const calls: CallFact[] = [];
    const topLevel = new Set<string>();
    const importBindings = new Set<string>();
    let errors = 0;

    // Pre-pass: names that make a call 'resolved' (top-level defs/classes/assignments and import bindings).
    for (const st of tree.rootNode.namedChildren) {
      if (!st) continue;
      const def = st.type === 'decorated_definition' ? st.childForFieldName('definition') : st;
      if (def && (def.type === 'function_definition' || def.type === 'class_definition')) {
        const nm = def.childForFieldName('name');
        if (nm) topLevel.add(nm.text);
      }
    }

    const addCall = (callee: string, node: TsNode): void => {
      if (calls.length >= maxCalls) return;
      const root = callee.split(/[.(]/)[0];
      const certainty: Certainty = importBindings.has(root) || topLevel.has(root) ? 'resolved' : 'heuristic';
      calls.push({ callee, line: node.startPosition.row + 1, certainty });
    };

    const endLine = (n: TsNode): number =>
      n.endPosition.column === 0 && n.endPosition.row > n.startPosition.row ? n.endPosition.row : n.endPosition.row + 1;

    const handleImport = (n: TsNode, ctx: Ctx): void => {
      const line = n.startPosition.row + 1;
      if (n.type === 'import_statement') {
        for (const c of n.namedChildren) {
          if (!c) continue;
          let spec: string | null = null;
          let local = '';
          if (c.type === 'dotted_name') {
            spec = dotted(c);
            local = spec.split('.')[0];
          } else if (c.type === 'aliased_import') {
            const nm = c.childForFieldName('name');
            const al = c.childForFieldName('alias');
            if (nm) {
              spec = dotted(nm);
              local = al ? al.text : spec.split('.')[0];
            }
          }
          if (spec === null) continue;
          importBindings.add(local);
          imports.push({ specifier: spec, names: [], kind: 'python-import', typeOnly: ctx.typeChecking, line, literal: true });
          localNames.push([local]);
        }
        return;
      }
      // import_from_statement
      const mod = n.childForFieldName('module_name');
      if (!mod && n.type !== 'future_import_statement') return;
      const spec = mod ? dotted(mod) : '__future__';
      const names: string[] = [];
      const locals: string[] = [];
      let afterImport = false;
      for (const c of n.children) {
        if (!c) continue;
        if (!afterImport) {
          if (c.type === 'import') afterImport = true;
          continue;
        }
        if (c.type === 'wildcard_import') names.push('*');
        else if (c.type === 'dotted_name') {
          names.push(dotted(c));
          locals.push(dotted(c));
        } else if (c.type === 'aliased_import') {
          const nm = c.childForFieldName('name');
          const al = c.childForFieldName('alias');
          if (nm) {
            names.push(dotted(nm));
            locals.push(al ? al.text : dotted(nm));
          }
        }
      }
      for (const l of locals) importBindings.add(l);
      imports.push({ specifier: spec, names, kind: 'python-from', typeOnly: ctx.typeChecking, line, literal: true });
      localNames.push(locals);
    };

    const walk = (n: TsNode, ctx: Ctx, depth: number): void => {
      if (depth > MAX_DEPTH) {
        errors++;
        return;
      }
      if (n.isError || n.isMissing) errors++;
      switch (n.type) {
        case 'import_statement':
        case 'import_from_statement':
        case 'future_import_statement':
          handleImport(n, ctx);
          return;
        case 'function_definition': {
          const nm = n.childForFieldName('name');
          if (nm) {
            const isAsync = n.children.some(c => c?.type === 'async');
            const isMethod = ctx.cls !== undefined;
            const topLevelFn = !isMethod && !ctx.inFunction;
            const exported = topLevelFn && !nm.text.startsWith('_');
            const sym: SymbolFact = {
              name: nm.text,
              kind: isMethod ? 'method' : 'function',
              startLine: n.startPosition.row + 1,
              endLine: endLine(n),
              async: isAsync,
              exported,
            };
            if (isMethod) sym.parent = ctx.cls;
            symbols.push(sym);
            if (exported) exportsOut.push({ name: nm.text, kind: 'function', line: sym.startLine });
          }
          const inner: Ctx = { cls: undefined, inFunction: true, typeChecking: ctx.typeChecking };
          for (const c of n.children) if (c) walk(c, inner, depth + 1);
          return;
        }
        case 'class_definition': {
          const nm = n.childForFieldName('name');
          let inner: Ctx = ctx;
          if (nm) {
            const exported = !ctx.inFunction && ctx.cls === undefined && !nm.text.startsWith('_');
            const sym: SymbolFact = {
              name: nm.text,
              kind: 'class',
              startLine: n.startPosition.row + 1,
              endLine: endLine(n),
              async: false,
              exported,
            };
            if (ctx.cls !== undefined) sym.parent = ctx.cls;
            symbols.push(sym);
            if (exported) exportsOut.push({ name: nm.text, kind: 'class', line: sym.startLine });
            inner = { cls: nm.text, inFunction: ctx.inFunction, typeChecking: ctx.typeChecking };
          }
          for (const c of n.children) if (c) walk(c, inner, depth + 1);
          return;
        }
        case 'decorator': {
          const expr = n.namedChildren[0];
          if (expr) {
            const target = expr.type === 'call' ? expr.childForFieldName('function') : expr;
            const t = calleeText(target);
            if (t) addCall(t, n);
            const args = expr.type === 'call' ? expr.childForFieldName('arguments') : null;
            if (args) walk(args, ctx, depth + 1);
          }
          return;
        }
        case 'call': {
          const t = calleeText(n.childForFieldName('function'));
          if (t) addCall(t, n);
          break;
        }
        case 'if_statement': {
          const cond = n.childForFieldName('condition');
          const guard = !!cond && /^(typing\.)?TYPE_CHECKING$/.test(cond.text.trim());
          if (guard) {
            const cons = n.childForFieldName('consequence');
            for (const c of n.children) if (c) walk(c, c.id === cons?.id ? { ...ctx, typeChecking: true } : ctx, depth + 1);
            return;
          }
          break;
        }
        default:
          break;
      }
      // Class bodies keep `cls`; anything nested in a plain statement keeps the same context.
      for (const c of n.children) if (c) walk(c, ctx, depth + 1);
    };

    walk(tree.rootNode, { inFunction: false, typeChecking: false }, 0);

    const facts: FileFacts = {
      path,
      language: 'python',
      parser: 'tree-sitter',
      loc: countLines(text),
      imports,
      exports: exportsOut,
      symbols,
      calls,
      parseErrors: errors,
    };
    return { facts, localNames };
  } finally {
    tree.delete(); // WASM memory is not garbage collected
  }
}
