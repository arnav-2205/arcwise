// TypeScript-compiler AST helpers for the JS/TS security rules. Parsing is syntactic only (no type checker, no
// file system access), so it is fast and safe on hostile input. Comments and string contents are never mistaken for code.
import ts from 'typescript';

export { ts };

export function parseJs(path: string, text: string): ts.SourceFile | null {
  try {
    const kind = /\.tsx$/i.test(path)
      ? ts.ScriptKind.TSX
      : /\.jsx$/i.test(path)
        ? ts.ScriptKind.JSX
        : /\.[cm]?js$/i.test(path)
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
    return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
  } catch {
    // The TypeScript parser does not throw on syntax errors; this guards against an internal failure on pathological input.
    return null;
  }
}

export function visit(node: ts.Node, cb: (n: ts.Node) => void): void {
  cb(node);
  ts.forEachChild(node, c => visit(c, cb));
}

export function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

export function endLineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
}

/** Removes parentheses, `as` casts, non-null assertions and `await`. */
export function unwrap(e: ts.Expression): ts.Expression {
  let cur: ts.Expression = e;
  for (;;) {
    if (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isSatisfiesExpression(cur)
    )
      cur = cur.expression;
    else if (ts.isAwaitExpression(cur)) cur = cur.expression;
    else return cur;
  }
}

/* ---------------- static values ---------------- */

export interface FileFacts {
  sf: ts.SourceFile;
  /** const NAME = <static string> declared anywhere in the file. */
  constStrings: Map<string, string>;
  /** local name -> imported module and member (member '*' = namespace/default/require of the whole module). */
  bindings: Map<string, { module: string; member: string }>;
}

function normModule(m: string): string {
  return m.replace(/^node:/, '');
}

export function collectFacts(sf: ts.SourceFile): FileFacts {
  const constStrings = new Map<string, string>();
  const bindings = new Map<string, { module: string; member: string }>();
  const requireModule = (init: ts.Expression | undefined): string | null => {
    if (!init) return null;
    const e = unwrap(init);
    if (
      ts.isCallExpression(e) &&
      ts.isIdentifier(e.expression) &&
      e.expression.text === 'require' &&
      e.arguments.length === 1 &&
      ts.isStringLiteralLike(e.arguments[0])
    )
      return normModule(e.arguments[0].text);
    return null;
  };
  visit(sf, n => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && n.importClause) {
      const module = normModule(n.moduleSpecifier.text);
      const ic = n.importClause;
      if (ic.name) bindings.set(ic.name.text, { module, member: '*' });
      if (ic.namedBindings) {
        if (ts.isNamespaceImport(ic.namedBindings)) bindings.set(ic.namedBindings.name.text, { module, member: '*' });
        else for (const el of ic.namedBindings.elements) bindings.set(el.name.text, { module, member: (el.propertyName ?? el.name).text });
      }
    } else if (ts.isVariableDeclaration(n)) {
      const mod = requireModule(n.initializer);
      if (mod && ts.isIdentifier(n.name)) bindings.set(n.name.text, { module: mod, member: '*' });
      else if (mod && ts.isObjectBindingPattern(n.name)) {
        for (const el of n.name.elements)
          if (ts.isIdentifier(el.name))
            bindings.set(el.name.text, {
              module: mod,
              member: (el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName : el.name).text,
            });
      } else if (ts.isIdentifier(n.name) && n.initializer) {
        const s = staticString(n.initializer, undefined);
        if (s !== null && n.parent && ts.isVariableDeclarationList(n.parent) && n.parent.flags & ts.NodeFlags.Const)
          constStrings.set(n.name.text, s);
        // const execAsync = promisify(exec)  /  util.promisify(exec): the alias keeps the module binding of its argument
        const e = unwrap(n.initializer);
        if (
          ts.isCallExpression(e) &&
          /(^|\.)promisify$/.test(e.expression.getText(sf)) &&
          e.arguments.length === 1 &&
          ts.isIdentifier(e.arguments[0])
        ) {
          const b = bindings.get(e.arguments[0].text);
          if (b) bindings.set(n.name.text, b);
        }
      }
    }
  });
  return { sf, constStrings, bindings };
}

/** The value of a compile-time constant string expression, or null if it depends on anything dynamic. */
export function staticString(e: ts.Expression, consts: Map<string, string> | undefined): string | null {
  const x = unwrap(e);
  if (ts.isStringLiteralLike(x)) return x.text;
  if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const a = staticString(x.left, consts);
    const b = staticString(x.right, consts);
    return a !== null && b !== null ? a + b : null;
  }
  if (ts.isTemplateExpression(x)) {
    let s = x.head.text;
    for (const sp of x.templateSpans) {
      const v = staticString(sp.expression, consts);
      if (v === null) return null;
      s += v + sp.literal.text;
    }
    return s;
  }
  if (ts.isNumericLiteral(x)) return x.text;
  if (ts.isIdentifier(x) && consts?.has(x.text)) return consts.get(x.text) ?? null;
  return null;
}

/* ---------------- module-aware call resolution ---------------- */

/** Text of a callee such as `cp.exec` or `exec`; null for computed callees. */
export function calleeParts(call: ts.CallExpression | ts.NewExpression): { object: string | null; name: string } | null {
  const c = unwrap(call.expression);
  if (ts.isIdentifier(c)) return { object: null, name: c.text };
  if (ts.isPropertyAccessExpression(c)) return { object: unwrap(c.expression).getText(), name: c.name.text };
  return null;
}

/** True when `call` invokes `member` of one of `modules` through an import, a require, a namespace or a promisified alias. */
export function isModuleCall(call: ts.CallExpression, facts: FileFacts, modules: string[], members: string[]): string | null {
  const parts = calleeParts(call);
  if (!parts) return null;
  const mods = new Set(modules.map(normModule));
  if (parts.object === null) {
    const b = facts.bindings.get(parts.name);
    if (b && mods.has(b.module) && b.member !== '*' && members.includes(b.member)) return b.member;
    if (b && mods.has(b.module) && b.member === '*' && members.includes('*')) return '*';
    return null;
  }
  // object may itself be a dotted chain such as fs.promises
  const head = parts.object.split('.')[0];
  const b = facts.bindings.get(head);
  if (b && mods.has(b.module) && b.member === '*' && members.includes(parts.name)) return parts.name;
  if (b && mods.has(b.module) && b.member !== '*' && parts.object === head && b.member === 'promises' && members.includes(parts.name))
    return parts.name;
  return null;
}

/* ---------------- request-derived values ---------------- */

const REQUEST_SOURCE =
  /\b(?:req|request|ctx|context|event)\.(?:query|body|params|headers|cookies|url|originalUrl|path|searchParams|queryStringParameters|pathParameters|files?)\b|\bsearchParams\.get\(|\b(?:req|request)\.(?:json|formData|text)\(|\bformData\.get\(|\bnew URL\((?:req|request)\.url\b/;

function enclosingFunction(n: ts.Node): ts.Node {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (ts.isFunctionLike(p) && !ts.isMethodSignature(p)) return p;
  }
  return n.getSourceFile();
}

export interface Taint {
  /** True when the expression contains request-derived data, directly or through a variable in the same function. */
  isTainted(e: ts.Node): boolean;
  /** True when the request-derived data appears literally in the expression (no variable in between). */
  isDirect(e: ts.Node): boolean;
}

export function buildTaint(sf: ts.SourceFile): Taint {
  const tainted = new Map<ts.Node, Set<string>>();
  const setFor = (fn: ts.Node): Set<string> => {
    let s = tainted.get(fn);
    if (!s) tainted.set(fn, (s = new Set()));
    return s;
  };
  const names = (b: ts.BindingName, out: string[]): void => {
    if (ts.isIdentifier(b)) out.push(b.text);
    else for (const el of b.elements) if (ts.isBindingElement(el)) names(el.name, out);
  };
  const exprTainted = (e: ts.Node, fn: ts.Node): boolean => {
    if (REQUEST_SOURCE.test(e.getText(sf))) return true;
    const set = tainted.get(fn);
    if (!set || set.size === 0) return false;
    let hit = false;
    visit(e, x => {
      if (ts.isIdentifier(x) && set.has(x.text)) hit = true;
    });
    return hit;
  };
  const decls: ts.VariableDeclaration[] = [];
  const assigns: ts.BinaryExpression[] = [];
  visit(sf, n => {
    if (ts.isVariableDeclaration(n) && n.initializer) decls.push(n);
    else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left)) assigns.push(n);
  });
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (const d of decls) {
      const fn = enclosingFunction(d);
      if (!d.initializer || !exprTainted(d.initializer, fn)) continue;
      const ns: string[] = [];
      names(d.name, ns);
      for (const nm of ns) {
        if (setFor(fn).has(nm)) continue;
        setFor(fn).add(nm);
        changed = true;
      }
    }
    for (const a of assigns) {
      const fn = enclosingFunction(a);
      const nm = (a.left as ts.Identifier).text;
      if (exprTainted(a.right, fn) && !setFor(fn).has(nm)) {
        setFor(fn).add(nm);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return {
    isTainted: e => exprTainted(e, enclosingFunction(e)),
    isDirect: e => REQUEST_SOURCE.test(e.getText(sf)),
  };
}
