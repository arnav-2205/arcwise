// Syntactic TypeScript/JavaScript analysis with the TypeScript Compiler API.
// Only ts.createSourceFile is used (no Program, no type checker): it is fast, needs no file system and tolerates syntax errors.
import ts from 'typescript';
import type { CallFact, Certainty, ExportFact, FileFacts, ImportFact, SourceLanguage, SymbolFact } from '../../contracts/analysis';
import { countLines } from './languages';
import type { AnalyzedFile } from './types';

const MAX_DEPTH = 600; // guards the recursion against pathological nesting (minified bundles)

function scriptKindOf(path: string): ts.ScriptKind {
  const lower = path.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.(js|mjs|cjs)$/.test(lower)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS; // .ts .mts .cts
}

/** `parseDiagnostics` is an internal field of SourceFile (not in the public typings); read it defensively. */
function syntaxErrorCount(sf: ts.SourceFile): number {
  const internal = sf as unknown as { parseDiagnostics?: readonly unknown[] };
  return Array.isArray(internal.parseDiagnostics) ? internal.parseDiagnostics.length : 0;
}

function modifierKinds(node: ts.Node): Set<ts.SyntaxKind> {
  const out = new Set<ts.SyntaxKind>();
  if (ts.canHaveModifiers(node)) for (const m of ts.getModifiers(node) ?? []) out.add(m.kind);
  return out;
}

function unwrap(e: ts.Expression): ts.Expression {
  let cur = e;
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isNonNullExpression(cur))
    cur = cur.expression;
  return cur;
}

function isFunctionLike(e: ts.Expression): e is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(e) || ts.isFunctionExpression(e);
}

function propName(n: ts.PropertyName | ts.BindingName | undefined, sf: ts.SourceFile): string | null {
  if (!n) return null;
  if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n) || ts.isStringLiteralLike(n) || ts.isNumericLiteral(n)) return n.text;
  if (ts.isComputedPropertyName(n)) return n.getText(sf).slice(0, 80);
  return null;
}

function bindingNames(n: ts.BindingName, out: string[]): void {
  if (ts.isIdentifier(n)) out.push(n.text);
  else
    for (const el of n.elements) {
      if (ts.isBindingElement(el)) bindingNames(el.name, out);
    }
}

function calleeText(e: ts.Expression): string | null {
  if (ts.isIdentifier(e)) return e.text;
  if (e.kind === ts.SyntaxKind.ThisKeyword) return 'this';
  if (ts.isPropertyAccessExpression(e)) {
    const inner = calleeText(e.expression);
    return inner ? `${inner}.${e.name.text}` : null;
  }
  if (ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e)) return calleeText(e.expression);
  if (ts.isCallExpression(e)) {
    const inner = calleeText(e.expression);
    return inner ? `${inner}()` : null;
  }
  return null;
}

function literalSpecifier(arg: ts.Expression | undefined): string | null {
  if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) return arg.text;
  return null;
}

/** Local names an `import` declaration binds, used to decide call certainty. */
function importLocals(d: ts.ImportDeclaration): string[] {
  const out: string[] = [];
  const c = d.importClause;
  if (!c) return out;
  if (c.name) out.push(c.name.text);
  if (c.namedBindings) {
    if (ts.isNamespaceImport(c.namedBindings)) out.push(c.namedBindings.name.text);
    else for (const el of c.namedBindings.elements) out.push(el.name.text);
  }
  return out;
}

export function parseTypeScript(path: string, text: string, language: SourceLanguage, maxCalls: number): AnalyzedFile {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKindOf(path));
  const lineOf = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const startLine = (n: ts.Node): number => lineOf(n.getStart(sf));

  const imports: ImportFact[] = [];
  const localNames: string[][] = [];
  const exportsOut: ExportFact[] = [];
  const symbols: SymbolFact[] = [];
  const calls: CallFact[] = [];
  const importBindings = new Set<string>();
  const topLevel = new Set<string>();
  const exportedLocal = new Set<string>();
  const pendingKinds: { fact: ExportFact; local: string }[] = [];
  let truncatedDepth = false;

  // Pre-pass over top-level statements: names that make a call 'resolved'.
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) for (const n of importLocals(st)) importBindings.add(n);
    else if (ts.isImportEqualsDeclaration(st)) importBindings.add(st.name.text);
    else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) && st.name) topLevel.add(st.name.text);
    else if (ts.isVariableStatement(st)) {
      const names: string[] = [];
      for (const d of st.declarationList.declarations) bindingNames(d.name, names);
      for (const n of names) topLevel.add(n);
    }
  }

  const addImport = (f: ImportFact, locals: string[]): void => {
    imports.push(f);
    localNames.push(locals);
  };

  const addSymbol = (
    name: string,
    kind: SymbolFact['kind'],
    start: number,
    end: number,
    isAsync: boolean,
    exported: boolean,
    parent?: string,
  ): void => {
    const s: SymbolFact = { name, kind, startLine: lineOf(start), endLine: lineOf(end), async: isAsync, exported };
    if (parent !== undefined) s.parent = parent;
    symbols.push(s);
  };

  const addCall = (callee: string, node: ts.Node): void => {
    if (calls.length >= maxCalls) return;
    const root = callee.split(/[.(]/)[0];
    const certainty: Certainty = root !== 'this' && (importBindings.has(root) || topLevel.has(root)) ? 'resolved' : 'heuristic';
    calls.push({ callee, line: startLine(node), certainty });
  };

  const addExport = (name: string, kind: ExportFact['kind'], node: ts.Node, local?: string): void => {
    const fact: ExportFact = { name, kind, line: startLine(node) };
    exportsOut.push(fact);
    if (local) pendingKinds.push({ fact, local });
  };

  const handleImportDecl = (d: ts.ImportDeclaration): void => {
    const spec = literalSpecifier(d.moduleSpecifier);
    if (spec === null) return;
    const c = d.importClause;
    const names: string[] = [];
    let typeOnly = false;
    if (c) {
      typeOnly = c.isTypeOnly;
      if (c.name) names.push(c.name.text);
      if (c.namedBindings) {
        if (ts.isNamespaceImport(c.namedBindings)) names.push('*');
        else {
          const els = c.namedBindings.elements;
          for (const el of els) names.push((el.propertyName ?? el.name).text);
          // `import { type A, type B } from 'x'` is type-only when nothing else is imported.
          if (!typeOnly && !c.name && els.length > 0 && els.every(el => el.isTypeOnly)) typeOnly = true;
        }
      }
    }
    addImport({ specifier: spec, names, kind: 'import', typeOnly, line: startLine(d), literal: true }, importLocals(d));
  };

  const handleExportDecl = (d: ts.ExportDeclaration): void => {
    const line = startLine(d);
    if (d.moduleSpecifier) {
      const spec = literalSpecifier(d.moduleSpecifier);
      if (spec === null) return;
      const names: string[] = [];
      if (!d.exportClause) {
        names.push('*');
        addExport('*', 're-export', d);
      } else if (ts.isNamespaceExport(d.exportClause)) {
        names.push('*');
        addExport(d.exportClause.name.text, 're-export', d);
      } else
        for (const el of d.exportClause.elements) {
          names.push((el.propertyName ?? el.name).text);
          addExport(el.name.text, 're-export', d);
        }
      addImport({ specifier: spec, names, kind: 'export-from', typeOnly: d.isTypeOnly, line, literal: true }, []);
    } else if (d.exportClause && ts.isNamedExports(d.exportClause)) {
      for (const el of d.exportClause.elements) {
        const local = (el.propertyName ?? el.name).text;
        exportedLocal.add(local);
        addExport(el.name.text, d.isTypeOnly || el.isTypeOnly ? 'type' : 'variable', d, local);
      }
    }
  };

  const requireNames = (call: ts.CallExpression): { names: string[]; locals: string[] } => {
    const p = call.parent;
    if (p && ts.isVariableDeclaration(p) && p.initializer === call) {
      if (ts.isIdentifier(p.name)) return { names: [p.name.text], locals: [p.name.text] };
      if (ts.isObjectBindingPattern(p.name)) {
        const names: string[] = [];
        const locals: string[] = [];
        for (const el of p.name.elements) {
          names.push(propName(el.propertyName ?? el.name, sf) ?? '');
          bindingNames(el.name, locals);
        }
        return { names: names.filter(Boolean), locals };
      }
    }
    if (p && ts.isPropertyAccessExpression(p) && p.expression === call) return { names: [p.name.text], locals: [] };
    return { names: [], locals: [] };
  };

  const handleCall = (node: ts.CallExpression): boolean => {
    const callee = node.expression;
    const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
    const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
    if (isDynamicImport || isRequire) {
      if (node.arguments.length === 0) return true;
      const spec = literalSpecifier(node.arguments[0]);
      const line = startLine(node);
      const kind = isDynamicImport ? 'dynamic-import' : 'require';
      const rn = isRequire ? requireNames(node) : { names: [], locals: [] };
      if (spec !== null) addImport({ specifier: spec, names: rn.names, kind, typeOnly: false, line, literal: true }, rn.locals);
      else
        addImport(
          { specifier: node.arguments[0].getText(sf).slice(0, 200), names: rn.names, kind, typeOnly: false, line, literal: false },
          [],
        );
      return true;
    }
    const text = calleeText(callee);
    if (text) addCall(text, node);
    return false;
  };

  const exprKind = (e: ts.Expression): ExportFact['kind'] => {
    const u = unwrap(e);
    if (isFunctionLike(u)) return 'function';
    if (ts.isClassExpression(u)) return 'class';
    return 'variable';
  };

  const handleAssignment = (node: ts.BinaryExpression): void => {
    const left = node.left;
    if (!ts.isPropertyAccessExpression(left)) return;
    const right = unwrap(node.right);
    const leftText = calleeText(left);
    if (leftText === 'module.exports') {
      addExport('default', 'default', node);
      if (ts.isIdentifier(right)) exportedLocal.add(right.text);
      else if (ts.isObjectLiteralExpression(right))
        for (const p of right.properties) {
          const name = p.name ? propName(p.name, sf) : null;
          if (!name) continue;
          if (ts.isShorthandPropertyAssignment(p)) {
            exportedLocal.add(name);
            addExport(name, 'variable', p, name);
          } else if (ts.isPropertyAssignment(p)) {
            if (ts.isIdentifier(unwrap(p.initializer))) exportedLocal.add((unwrap(p.initializer) as ts.Identifier).text);
            addExport(name, exprKind(p.initializer), p);
          } else addExport(name, 'function', p);
        }
      else if (isFunctionLike(right) || ts.isClassExpression(right))
        addSymbol('default', ts.isClassExpression(right) ? 'class' : 'function', node.getStart(sf), node.end, isAsyncFn(right), true);
      return;
    }
    if (leftText && /^(module\.)?exports\.[A-Za-z_$][\w$]*$/.test(leftText)) {
      const name = left.name.text;
      addExport(name, exprKind(right), node);
      if (ts.isIdentifier(right)) exportedLocal.add(right.text);
      else if (isFunctionLike(right)) addSymbol(name, 'function', node.getStart(sf), node.end, isAsyncFn(right), true);
    }
  };

  const isAsyncFn = (e: ts.Node): boolean => modifierKinds(e).has(ts.SyntaxKind.AsyncKeyword);

  const visit = (node: ts.Node, cls: string | undefined, depth: number): void => {
    if (depth > MAX_DEPTH) {
      truncatedDepth = true;
      return;
    }
    let childCls = cls;
    switch (node.kind) {
      case ts.SyntaxKind.ImportDeclaration:
        handleImportDecl(node as ts.ImportDeclaration);
        return;
      case ts.SyntaxKind.ExportDeclaration:
        handleExportDecl(node as ts.ExportDeclaration);
        return;
      case ts.SyntaxKind.ImportEqualsDeclaration: {
        const d = node as ts.ImportEqualsDeclaration;
        if (ts.isExternalModuleReference(d.moduleReference)) {
          const spec = literalSpecifier(d.moduleReference.expression);
          if (spec !== null)
            addImport(
              { specifier: spec, names: [d.name.text], kind: 'require', typeOnly: d.isTypeOnly, line: startLine(d), literal: true },
              [d.name.text],
            );
        }
        return;
      }
      case ts.SyntaxKind.ExportAssignment: {
        const d = node as ts.ExportAssignment;
        const e = unwrap(d.expression);
        addExport('default', 'default', d);
        if (ts.isIdentifier(e)) exportedLocal.add(e.text);
        else if (isFunctionLike(e) || ts.isClassExpression(e))
          addSymbol('default', ts.isClassExpression(e) ? 'class' : 'function', d.getStart(sf), d.end, isAsyncFn(e), true);
        break;
      }
      case ts.SyntaxKind.FunctionDeclaration: {
        const d = node as ts.FunctionDeclaration;
        if (d.body) {
          const mods = modifierKinds(d);
          const exported = mods.has(ts.SyntaxKind.ExportKeyword);
          const isDefault = mods.has(ts.SyntaxKind.DefaultKeyword);
          const name = d.name?.text ?? (isDefault ? 'default' : null);
          if (name) addSymbol(name, 'function', d.getStart(sf), d.end, mods.has(ts.SyntaxKind.AsyncKeyword), exported);
          if (exported) addExport(isDefault ? 'default' : (d.name?.text ?? 'default'), isDefault ? 'default' : 'function', d);
        }
        break;
      }
      case ts.SyntaxKind.ClassDeclaration:
      case ts.SyntaxKind.ClassExpression: {
        const d = node as ts.ClassLikeDeclaration;
        const mods = modifierKinds(d);
        const exported = mods.has(ts.SyntaxKind.ExportKeyword);
        const isDefault = mods.has(ts.SyntaxKind.DefaultKeyword);
        let name = d.name?.text ?? (isDefault ? 'default' : null);
        let start = d.getStart(sf);
        if (!name && d.parent && ts.isVariableDeclaration(d.parent) && ts.isIdentifier(d.parent.name)) {
          name = d.parent.name.text;
          start = (d.parent.parent.parent as ts.Node | undefined)?.getStart(sf) ?? start;
        }
        if (name) {
          addSymbol(name, 'class', start, d.end, false, exported);
          childCls = name;
        }
        if (ts.isClassDeclaration(d) && exported)
          addExport(isDefault ? 'default' : (d.name?.text ?? 'default'), isDefault ? 'default' : 'class', d);
        break;
      }
      case ts.SyntaxKind.MethodDeclaration:
      case ts.SyntaxKind.Constructor:
      case ts.SyntaxKind.GetAccessor:
      case ts.SyntaxKind.SetAccessor: {
        const d = node as ts.MethodDeclaration | ts.ConstructorDeclaration | ts.AccessorDeclaration;
        if (!d.body) break;
        const name = ts.isConstructorDeclaration(d) ? 'constructor' : propName(d.name, sf);
        if (!name) break;
        const parentIsClass = ts.isClassLike(d.parent);
        if (parentIsClass) addSymbol(name, 'method', d.getStart(sf), d.end, isAsyncFn(d), false, cls);
        else addSymbol(name, 'function', d.getStart(sf), d.end, isAsyncFn(d), false);
        break;
      }
      case ts.SyntaxKind.PropertyDeclaration: {
        const d = node as ts.PropertyDeclaration;
        const init = d.initializer ? unwrap(d.initializer) : undefined;
        const name = propName(d.name, sf);
        if (init && isFunctionLike(init) && name) addSymbol(name, 'method', d.getStart(sf), d.end, isAsyncFn(init), false, cls);
        break;
      }
      case ts.SyntaxKind.PropertyAssignment: {
        const d = node as ts.PropertyAssignment;
        const init = unwrap(d.initializer);
        const name = propName(d.name, sf);
        if (isFunctionLike(init) && name) addSymbol(name, 'function', d.getStart(sf), d.end, isAsyncFn(init), false);
        break;
      }
      case ts.SyntaxKind.VariableStatement: {
        const st = node as ts.VariableStatement;
        if (modifierKinds(st).has(ts.SyntaxKind.ExportKeyword))
          for (const d of st.declarationList.declarations) {
            const names: string[] = [];
            bindingNames(d.name, names);
            const kind: ExportFact['kind'] = d.initializer ? exprKind(d.initializer) : 'variable';
            for (const n of names) addExport(n, kind, d);
          }
        break;
      }
      case ts.SyntaxKind.VariableDeclaration: {
        const d = node as ts.VariableDeclaration;
        if (ts.isIdentifier(d.name) && d.initializer) {
          const init = unwrap(d.initializer);
          if (isFunctionLike(init)) {
            const list = d.parent;
            const stmt = list && ts.isVariableDeclarationList(list) ? list.parent : undefined;
            const exported = !!stmt && ts.isVariableStatement(stmt) && modifierKinds(stmt).has(ts.SyntaxKind.ExportKeyword);
            const first = !!list && ts.isVariableDeclarationList(list) && list.declarations[0] === d;
            const start = first && stmt ? stmt.getStart(sf) : d.getStart(sf);
            addSymbol(d.name.text, 'function', start, d.end, isAsyncFn(init), exported);
          }
        }
        break;
      }
      case ts.SyntaxKind.BinaryExpression: {
        const b = node as ts.BinaryExpression;
        if (b.operatorToken.kind === ts.SyntaxKind.EqualsToken) handleAssignment(b);
        break;
      }
      case ts.SyntaxKind.InterfaceDeclaration:
      case ts.SyntaxKind.TypeAliasDeclaration:
      case ts.SyntaxKind.EnumDeclaration:
      case ts.SyntaxKind.ModuleDeclaration: {
        const d = node as ts.InterfaceDeclaration | ts.TypeAliasDeclaration | ts.EnumDeclaration | ts.ModuleDeclaration;
        if (modifierKinds(d).has(ts.SyntaxKind.ExportKeyword) && ts.isIdentifier(d.name)) {
          const isType = ts.isInterfaceDeclaration(d) || ts.isTypeAliasDeclaration(d);
          addExport(d.name.text, isType ? 'type' : 'variable', d);
        }
        break;
      }
      case ts.SyntaxKind.CallExpression:
        handleCall(node as ts.CallExpression);
        break;
      case ts.SyntaxKind.NewExpression: {
        const t = calleeText((node as ts.NewExpression).expression);
        if (t) addCall(t, node);
        break;
      }
      default:
        break;
    }
    ts.forEachChild(node, c => visit(c, childCls, depth + 1));
  };

  visit(sf, undefined, 0);

  // `export { a }`, `export default a`, `module.exports = { a }`: mark local symbols as exported and refine export kinds.
  const byName = new Map<string, SymbolFact>();
  for (const s of symbols) if (s.parent === undefined && !byName.has(s.name)) byName.set(s.name, s);
  for (const n of exportedLocal) {
    const s = byName.get(n);
    if (s) s.exported = true;
  }
  for (const { fact, local } of pendingKinds) {
    const s = byName.get(local);
    if (s && fact.kind === 'variable') fact.kind = s.kind === 'method' ? 'function' : s.kind;
  }

  const facts: FileFacts = {
    path,
    language,
    parser: 'typescript-ast',
    loc: countLines(text),
    imports,
    exports: exportsOut,
    symbols: symbols.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine),
    calls,
    parseErrors: syntaxErrorCount(sf) + (truncatedDepth ? 1 : 0),
  };
  return { facts, localNames };
}
