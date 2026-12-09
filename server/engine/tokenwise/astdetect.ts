// TypeScript/JavaScript call-site detection with the TypeScript Compiler API (syntax only: no Program, no type checker).
//
// Calls are recognised by callee path (`openai.chat.completions.create`), arguments are read as object literals,
// loop ancestry comes from the real syntax tree, and models/prompts are resolved through string literals, consts,
// env defaults and imported constants. Evidence of the provider SDK (imports) is required where the callee path alone
// is ambiguous, so `prisma.messages.create({ data })` is not an LLM call.
import { createHash } from 'node:crypto';
import path from 'node:path';
import ts from 'typescript';
import type { SourceFile } from '../source';
import { estimateTokens } from '../text';
import { compatProvider, LLM_PATH, providerForUrl } from './providers';
import type { ModelResolution, RawSite } from './types';

export interface AstContext {
  files: Map<string, SourceFile>;
  readText(rel: string): Promise<string | null>;
  resolveImport(from: string, spec: string): string | null;
}

/* ---------------- file views ---------------- */

interface Binding {
  spec: string;
  imported: string;
}

interface FileView {
  path: string;
  file: SourceFile;
  sf: ts.SourceFile;
  imports: Map<string, Binding>;
  specs: Set<string>;
}

interface Located<T> {
  node: T;
  fv: FileView;
}

const SCRIPT_KIND: Record<string, ts.ScriptKind> = {
  '.tsx': ts.ScriptKind.TSX,
  '.jsx': ts.ScriptKind.JSX,
  '.js': ts.ScriptKind.JS,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
};

export function isJsLike(language: string): boolean {
  return language === 'TypeScript' || language === 'JavaScript';
}

function parseFile(file: SourceFile): FileView {
  const ext = path.posix.extname(file.path).toLowerCase();
  const sf = ts.createSourceFile(file.path, file.text, ts.ScriptTarget.Latest, true, SCRIPT_KIND[ext] ?? ts.ScriptKind.TS);
  const imports = new Map<string, Binding>();
  const specs = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteralLike(n.moduleSpecifier)) {
      const spec = n.moduleSpecifier.text;
      specs.add(spec);
      const c = n.importClause;
      if (c?.name) imports.set(c.name.text, { spec, imported: 'default' });
      if (c?.namedBindings) {
        if (ts.isNamespaceImport(c.namedBindings)) imports.set(c.namedBindings.name.text, { spec, imported: '*' });
        else for (const el of c.namedBindings.elements) imports.set(el.name.text, { spec, imported: (el.propertyName ?? el.name).text });
      }
    } else if (ts.isVariableDeclaration(n) && n.initializer) {
      const call = unwrap(n.initializer);
      if (
        ts.isCallExpression(call) &&
        ts.isIdentifier(call.expression) &&
        call.expression.text === 'require' &&
        call.arguments[0] &&
        ts.isStringLiteralLike(call.arguments[0])
      ) {
        const spec = call.arguments[0].text;
        specs.add(spec);
        if (ts.isIdentifier(n.name)) imports.set(n.name.text, { spec, imported: '*' });
        else if (ts.isObjectBindingPattern(n.name))
          for (const el of n.name.elements)
            if (ts.isIdentifier(el.name))
              imports.set(el.name.text, {
                spec,
                imported: (el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName : el.name).text,
              });
      }
    } else if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword &&
      n.arguments[0] &&
      ts.isStringLiteralLike(n.arguments[0])
    ) {
      specs.add(n.arguments[0].text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { path: file.path, file, sf, imports, specs };
}

/* ---------------- small syntax helpers ---------------- */

function unwrap(e: ts.Expression): ts.Expression {
  let cur = e;
  for (;;) {
    if (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isAwaitExpression(cur)
    )
      cur = cur.expression;
    else return cur;
  }
}

/** Dotted path of a callee: `openai.chat.completions.create`; calls on the way are written `fn()`. */
export function calleePath(e: ts.Expression): string {
  const x = unwrap(e);
  if (ts.isIdentifier(x)) return x.text;
  if (x.kind === ts.SyntaxKind.ThisKeyword) return 'this';
  if (ts.isPropertyAccessExpression(x)) return `${calleePath(x.expression)}.${x.name.text}`;
  if (ts.isElementAccessExpression(x) && ts.isStringLiteralLike(x.argumentExpression))
    return `${calleePath(x.expression)}.${x.argumentExpression.text}`;
  if (ts.isCallExpression(x) || ts.isNewExpression(x)) return `${calleePath(x.expression)}()`;
  return '?';
}

const lineOf = (sf: ts.SourceFile, pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;
const linesOf = (sf: ts.SourceFile, n: ts.Node): [number, number] => [lineOf(sf, n.getStart(sf)), lineOf(sf, n.getEnd())];

function propName(n: ts.PropertyName): string | null {
  if (ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isNumericLiteral(n)) return n.text;
  if (ts.isComputedPropertyName(n) && ts.isStringLiteralLike(n.expression)) return n.expression.text;
  return null;
}

const isFunctionLike = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(n) ||
  ts.isFunctionExpression(n) ||
  ts.isArrowFunction(n) ||
  ts.isMethodDeclaration(n) ||
  ts.isConstructorDeclaration(n) ||
  ts.isGetAccessor(n) ||
  ts.isSetAccessor(n);

/** A function that has its own name: declarations, methods, and `const f = () => ...`. Callbacks passed inline are not named. */
function isNamedBoundary(n: ts.Node): boolean {
  if (
    ts.isFunctionDeclaration(n) ||
    ts.isMethodDeclaration(n) ||
    ts.isConstructorDeclaration(n) ||
    ts.isGetAccessor(n) ||
    ts.isSetAccessor(n)
  )
    return true;
  if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && n.parent) {
    return ts.isVariableDeclaration(n.parent) || ts.isPropertyDeclaration(n.parent) || ts.isPropertyAssignment(n.parent);
  }
  return false;
}

function enclosingNamedFunction(n: ts.Node): ts.Node | null {
  for (let p = n.parent; p; p = p.parent) if (isNamedBoundary(p)) return p;
  return null;
}

/** Name of the function containing a node, as the id of a call site would use it. */
function functionNameOf(n: ts.Node): string | null {
  const f = enclosingNamedFunction(n);
  if (!f) return null;
  if ((ts.isFunctionDeclaration(f) || ts.isMethodDeclaration(f)) && f.name) return f.name.getText();
  if (
    f.parent &&
    (ts.isVariableDeclaration(f.parent) || ts.isPropertyAssignment(f.parent) || ts.isPropertyDeclaration(f.parent)) &&
    f.parent.name
  )
    return f.parent.name.getText();
  return null;
}

/* ---------------- loops ---------------- */

const ITERATING_METHODS = new Set([
  'map',
  'forEach',
  'flatMap',
  'reduce',
  'reduceRight',
  'filter',
  'some',
  'every',
  'find',
  'findIndex',
  'mapAsync',
]);

/**
 * True when the call executes once per item of a loop: inside the body of for/for-of/for-in/while/do, or inside a
 * callback given to map/forEach/flatMap/reduce/filter/... or to Promise.all over a mapped collection. The walk stops at
 * the nearest named function, so a loop that merely calls the function that makes the request is not seen from there.
 */
export function isInLoopAst(node: ts.Node): boolean {
  let child: ts.Node = node;
  for (let p: ts.Node | undefined = node.parent; p; child = p, p = p.parent) {
    if (ts.isForOfStatement(p) || ts.isForInStatement(p)) {
      if (p.statement === child) return true;
    } else if (ts.isForStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p)) {
      if (
        p.statement === child ||
        (ts.isForStatement(p) && (p.condition === child || p.incrementor === child)) ||
        ts.isWhileStatement(p) ||
        ts.isDoStatement(p)
      )
        return true;
    } else if (isFunctionLike(p)) {
      const call = p.parent;
      if (call && ts.isCallExpression(call) && call.arguments.includes(p as ts.Expression)) {
        const callee = unwrap(call.expression);
        if (ts.isPropertyAccessExpression(callee) && ITERATING_METHODS.has(callee.name.text)) return true;
      }
      if (isNamedBoundary(p)) return false;
    } else if (ts.isCallExpression(p) && /^Promise\.(?:all|allSettled|race|any)$/.test(calleePath(p.expression))) {
      // Promise.all over a computed collection (not a fixed list of distinct calls) fans out once per item.
      const arg = p.arguments[0] ? unwrap(p.arguments[0]) : null;
      if (arg && !ts.isArrayLiteralExpression(arg) && p.arguments[0] === child) return true;
    }
  }
  return false;
}

/* ---------------- resolution ---------------- */

interface StrRes {
  text: string;
  static: boolean;
  how: ModelResolution;
  /** Same convention as PromptInfo.source. */
  source: string;
  origin: { file: string; lines: [number, number] } | null;
}

const rankHow = (a: ModelResolution, b: ModelResolution): ModelResolution => {
  const order: ModelResolution[] = ['literal', 'constant', 'env-default', 'dynamic'];
  return order[Math.max(order.indexOf(a), order.indexOf(b))];
};

const PROMPT_FILE = /\.(?:txt|md|prompt|j2|jinja|tmpl)$/;
const MAX_DEPTH = 5;

function isEnvAccess(e: ts.Expression): boolean {
  const p = calleePath(e);
  return (
    /^process\.env\./.test(p) ||
    /^import\.meta\.env\./.test(p) ||
    /^Deno\.env\.get\(\)$/.test(p) ||
    /^Bun\.env\./.test(p) ||
    (ts.isCallExpression(unwrap(e)) && /^Deno\.env\.get$/.test(calleePath((unwrap(e) as ts.CallExpression).expression)))
  );
}

class Resolver {
  private views = new Map<string, FileView>();
  constructor(private ctx: AstContext) {}

  view(p: string): FileView | null {
    const hit = this.views.get(p);
    if (hit) return hit;
    const f = this.ctx.files.get(p);
    if (!f || !isJsLike(f.language)) return null;
    const fv = parseFile(f);
    this.views.set(p, fv);
    return fv;
  }

  register(fv: FileView): void {
    this.views.set(fv.path, fv);
  }

  /** Initializer of a variable visible at `from`: lexical scopes first, then the imported module's top level. */
  lookupIdent(name: string, from: ts.Node, fv: FileView, depth = 0): Located<ts.Expression> | 'param' | null {
    if (depth > MAX_DEPTH) return null;
    for (let p: ts.Node | undefined = from; p; p = p.parent) {
      if (isFunctionLike(p)) {
        for (const prm of p.parameters) if (ts.isIdentifier(prm.name) && prm.name.text === name) return 'param';
      }
      if (ts.isBlock(p) || ts.isSourceFile(p) || ts.isModuleBlock(p) || ts.isCaseClause(p) || ts.isDefaultClause(p)) {
        const stmts: readonly ts.Statement[] = ts.isCaseClause(p) || ts.isDefaultClause(p) ? p.statements : p.statements;
        for (const s of stmts) {
          if (!ts.isVariableStatement(s)) continue;
          for (const d of s.declarationList.declarations)
            if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) return { node: d.initializer, fv };
        }
      }
    }
    const b = fv.imports.get(name);
    if (b) return this.lookupExport(fv.path, b.spec, b.imported, depth + 1);
    return null;
  }

  lookupExport(fromPath: string, spec: string, imported: string, depth: number): Located<ts.Expression> | null {
    if (depth > MAX_DEPTH) return null;
    const to = this.ctx.resolveImport(fromPath, spec);
    const tv = to ? this.view(to) : null;
    if (!tv || imported === '*') return null;
    for (const s of tv.sf.statements) {
      if (imported === 'default' && ts.isExportAssignment(s) && !s.isExportEquals) {
        const e = unwrap(s.expression);
        if (ts.isIdentifier(e)) {
          const r = this.lookupIdent(e.text, s, tv, depth + 1);
          return r && r !== 'param' ? r : null;
        }
        return { node: s.expression, fv: tv };
      }
      if (ts.isVariableStatement(s) && imported !== 'default') {
        for (const d of s.declarationList.declarations)
          if (ts.isIdentifier(d.name) && d.name.text === imported && d.initializer) return { node: d.initializer, fv: tv };
      }
    }
    // Re-exports: export { X } from './y'  /  export * from './y'
    for (const s of tv.sf.statements) {
      if (!ts.isExportDeclaration(s) || !s.moduleSpecifier || !ts.isStringLiteralLike(s.moduleSpecifier)) continue;
      const named = s.exportClause && ts.isNamedExports(s.exportClause) ? s.exportClause.elements : null;
      if (named) {
        const el = named.find(x => x.name.text === imported);
        if (el) return this.lookupExport(tv.path, s.moduleSpecifier.text, (el.propertyName ?? el.name).text, depth + 1);
      } else if (!s.exportClause) {
        const r = this.lookupExport(tv.path, s.moduleSpecifier.text, imported, depth + 1);
        if (r) return r;
      }
    }
    return null;
  }

  /** The object literal an expression stands for (literal, const, JSON.stringify(obj), spread source). */
  asObject(expr: ts.Expression, fv: FileView, depth = 0): Located<ts.ObjectLiteralExpression> | null {
    if (depth > MAX_DEPTH) return null;
    const e = unwrap(expr);
    if (ts.isObjectLiteralExpression(e)) return { node: e, fv };
    if (ts.isIdentifier(e)) {
      const r = this.lookupIdent(e.text, e, fv);
      return r && r !== 'param' ? this.asObject(r.node, r.fv, depth + 1) : null;
    }
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
      const m = this.member(e, fv, depth);
      return m ? this.asObject(m.node, m.fv, depth + 1) : null;
    }
    if (ts.isCallExpression(e) && calleePath(e.expression) === 'JSON.stringify' && e.arguments[0])
      return this.asObject(e.arguments[0], fv, depth + 1);
    return null;
  }

  asArray(expr: ts.Expression, fv: FileView, depth = 0): Located<ts.ArrayLiteralExpression> | null {
    if (depth > MAX_DEPTH) return null;
    const e = unwrap(expr);
    if (ts.isArrayLiteralExpression(e)) return { node: e, fv };
    if (ts.isIdentifier(e)) {
      const r = this.lookupIdent(e.text, e, fv);
      return r && r !== 'param' ? this.asArray(r.node, r.fv, depth + 1) : null;
    }
    return null;
  }

  /** First property with one of `names`, following spreads of known objects. */
  prop(obj: Located<ts.ObjectLiteralExpression>, names: readonly string[], depth = 0): Located<ts.Expression> | null {
    if (depth > MAX_DEPTH) return null;
    for (const p of obj.node.properties) {
      if (ts.isPropertyAssignment(p)) {
        const n = propName(p.name);
        if (n && names.includes(n)) return { node: p.initializer, fv: obj.fv };
      } else if (ts.isShorthandPropertyAssignment(p)) {
        if (names.includes(p.name.text)) return { node: p.name, fv: obj.fv };
      } else if (ts.isSpreadAssignment(p)) {
        const o = this.asObject(p.expression, obj.fv, depth + 1);
        const r = o ? this.prop(o, names, depth + 1) : null;
        if (r) return r;
      }
    }
    return null;
  }

  /** Property looked up in the object and in its usual nested option bags (config, generationConfig, ...). */
  deepProp(obj: Located<ts.ObjectLiteralExpression>, names: readonly string[]): Located<ts.Expression> | null {
    const direct = this.prop(obj, names);
    if (direct) return direct;
    for (const bag of ['config', 'generationConfig', 'generation_config', 'parameters', 'options', 'modelKwargs', 'settings']) {
      const b = this.prop(obj, [bag]);
      const o = b ? this.asObject(b.node, b.fv) : null;
      const r = o ? this.prop(o, names) : null;
      if (r) return r;
    }
    return null;
  }

  async number(expr: ts.Expression, fv: FileView, depth = 0): Promise<number | null> {
    if (depth > MAX_DEPTH) return null;
    const e = unwrap(expr);
    if (ts.isNumericLiteral(e)) return Number(e.text.replace(/_/g, ''));
    if (ts.isIdentifier(e)) {
      const r = this.lookupIdent(e.text, e, fv);
      return r && r !== 'param' ? this.number(r.node, r.fv, depth + 1) : null;
    }
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
      const r = this.member(e, fv, depth);
      return r ? this.number(r.node, r.fv, depth + 1) : null;
    }
    if (
      ts.isBinaryExpression(e) &&
      (e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || e.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      const l = isEnvAccess(unwrap(e.left)) || ts.isCallExpression(unwrap(e.left)) ? null : await this.number(e.left, fv, depth + 1);
      return l ?? (await this.number(e.right, fv, depth + 1));
    }
    if (ts.isCallExpression(e) && /^(?:Number|parseInt|parseFloat)$/.test(calleePath(e.expression)) && e.arguments[0])
      return this.number(e.arguments[0], fv, depth + 1);
    return null;
  }

  /** `CONFIG.model` / `prompts["system"]` where the object is a known const. */
  member(e: ts.PropertyAccessExpression | ts.ElementAccessExpression, fv: FileView, depth: number): Located<ts.Expression> | null {
    const key = ts.isPropertyAccessExpression(e)
      ? e.name.text
      : ts.isStringLiteralLike(e.argumentExpression)
        ? e.argumentExpression.text
        : null;
    if (!key) return null;
    const o = this.asObject(e.expression, fv, depth + 1);
    return o ? this.prop(o, [key]) : null;
  }

  async string(expr: ts.Expression, fv: FileView, depth = 0): Promise<StrRes | null> {
    if (depth > MAX_DEPTH) return null;
    const e = unwrap(expr);
    const here = (text: string, stat: boolean, source = 'inline'): StrRes => ({
      text,
      static: stat,
      how: 'literal',
      source,
      origin: { file: fv.path, lines: linesOf(fv.sf, e) },
    });

    if (ts.isStringLiteralLike(e)) return here(e.text, true);
    if (ts.isTemplateExpression(e)) {
      let text = e.head.text;
      for (const span of e.templateSpans) text += `{{${span.expression.getText(fv.sf)}}}` + span.literal.text;
      return here(text, false);
    }
    if (ts.isTaggedTemplateExpression(e)) return this.string(e.template, fv, depth + 1);
    if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind;
      if (op === ts.SyntaxKind.PlusToken) {
        let text = '';
        let stat = true;
        let any = false;
        let how: ModelResolution = 'literal';
        for (const part of flattenPlus(e)) {
          const v = await this.string(part, fv, depth + 1);
          if (v) {
            text += v.text;
            stat &&= v.static;
            any = true;
            how = rankHow(how, v.how);
          } else {
            text += `{{${part.getText(fv.sf)}}}`;
            stat = false;
          }
        }
        return any ? { ...here(text, stat), how } : null;
      }
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
        if (isEnvAccess(unwrap(e.left))) {
          const r = await this.string(e.right, fv, depth + 1);
          return r ? { ...r, how: 'env-default' } : null;
        }
        return (await this.string(e.left, fv, depth + 1)) ?? (await this.string(e.right, fv, depth + 1));
      }
      return null;
    }
    if (ts.isIdentifier(e)) {
      const r = this.lookupIdent(e.text, e, fv);
      if (!r || r === 'param') return null;
      const inner = await this.string(r.node, r.fv, depth + 1);
      if (!inner) return null;
      const cross = r.fv.path !== fv.path;
      return {
        ...inner,
        how: rankHow(inner.how, cross ? 'constant' : 'literal'),
        source: inner.source === 'inline' ? `constant ${e.text}${cross ? ` in ${r.fv.path}` : ''}` : inner.source,
      };
    }
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
      const r = this.member(e, fv, depth);
      if (!r) return null;
      const inner = await this.string(r.node, r.fv, depth + 1);
      if (!inner) return null;
      const cross = r.fv.path !== fv.path;
      return {
        ...inner,
        how: rankHow(inner.how, cross ? 'constant' : 'literal'),
        source: inner.source === 'inline' ? `constant ${calleePath(e)}${cross ? ` in ${r.fv.path}` : ''}` : inner.source,
      };
    }
    if (ts.isCallExpression(e)) return this.stringFromCall(e, fv, depth);
    return null;
  }

  private async stringFromCall(e: ts.CallExpression, fv: FileView, depth: number): Promise<StrRes | null> {
    const callee = unwrap(e.expression);
    const cp = calleePath(callee);
    if (ts.isPropertyAccessExpression(callee) && /^(?:trim|trimStart|trimEnd|toString|normalize)$/.test(callee.name.text))
      return this.string(callee.expression, fv, depth + 1);
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'join') {
      const arr = this.asArray(callee.expression, fv);
      if (!arr) return null;
      const sep = e.arguments[0] ? await this.string(e.arguments[0], fv, depth + 1) : null;
      const parts: string[] = [];
      let stat = true;
      let how: ModelResolution = 'literal';
      for (const el of arr.node.elements) {
        const v = ts.isSpreadElement(el) ? null : await this.string(el, arr.fv, depth + 1);
        parts.push(v ? v.text : `{{${el.getText(arr.fv.sf)}}}`);
        stat &&= !!v && v.static;
        if (v) how = rankHow(how, v.how);
      }
      return {
        text: parts.join(sep?.text ?? ','),
        static: stat,
        how,
        source: 'inline',
        origin: { file: arr.fv.path, lines: linesOf(arr.fv.sf, arr.node) },
      };
    }
    // fs.readFileSync(path.join(__dirname, "prompts/system.md"), "utf8")
    if (/(?:^|\.)(?:readFileSync|readFile|readText)$/.test(cp)) {
      const literals: string[] = [];
      const collect = (n: ts.Node): void => {
        if (ts.isStringLiteralLike(n) && PROMPT_FILE.test(n.text)) literals.push(n.text);
        ts.forEachChild(n, collect);
      };
      collect(e);
      for (const lit of literals) {
        const rel = lit.replace(/^\.\//, '');
        for (const cand of [path.posix.join(path.posix.dirname(fv.path), rel), rel, ...(rel.includes('/') ? [] : ['prompts/' + rel])]) {
          const t = await this.ctx.readText(cand);
          if (t != null) {
            const norm = path.posix.normalize(cand);
            return {
              text: t,
              static: !/\{\{|\$\{/.test(t),
              how: 'literal',
              source: `file ${norm}`,
              origin: { file: norm, lines: [1, t.split('\n').length] },
            };
          }
        }
      }
      return null;
    }
    return null;
  }

  /** Model id from `model: "x"`, `model: openai("x")`, `model: openai.chat(MODEL)`, env defaults and constants. */
  async model(expr: ts.Expression, fv: FileView): Promise<{ value: string; how: ModelResolution }> {
    const e = unwrap(expr);
    let inner: ts.Expression = e;
    if (ts.isCallExpression(e) && e.arguments[0] && AI_PROVIDER_CALLEE.test(calleePath(e.expression))) inner = e.arguments[0];
    const r = await this.string(inner, fv);
    if (r && r.static && r.text.trim() && !r.text.includes('{{')) return { value: r.text.trim(), how: r.how };
    return { value: 'dynamic', how: 'dynamic' };
  }
}

const AI_PROVIDER_CALLEE =
  /^(?:openai|anthropic|google|azure|mistral|groq|openrouter|deepseek|xai|together|togetherai|vertex|bedrock|perplexity|fireworks|cohere|ollama|createOpenAI\(\)|createAnthropic\(\)|createGoogleGenerativeAI\(\)|createOpenRouter\(\)|createAzure\(\)|createGroq\(\)|createMistral\(\)|createDeepSeek\(\)|createXai\(\))(?:\.\w+)?$/;

function flattenPlus(e: ts.Expression): ts.Expression[] {
  const x = unwrap(e);
  if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.PlusToken)
    return [...flattenPlus(x.left), ...flattenPlus(x.right)];
  return [x];
}

/* ---------------- call classification ---------------- */

type Kind = 'sdk' | 'http' | 'ctor' | 'google-model';

interface Match {
  provider: string;
  api: string;
  kind: Kind;
  /** Text of the callee used for the "streaming" decision (the old detector tested the matched text). */
  name: string;
}

const OPENAI_COMPAT_PKGS = [
  'openai',
  '@azure/openai',
  'groq-sdk',
  'together-ai',
  '@openrouter/sdk',
  '@mistralai/mistralai',
  'openai/index.mjs',
];
const AI_FUNCS = new Set(['generateText', 'streamText', 'generateObject', 'streamObject']);
const AI_EMBED = new Set(['embed', 'embedMany']);
const HTTP_FUNCS = new Set([
  'fetch',
  'axios',
  'axios.post',
  'axios.request',
  'ky.post',
  'got.post',
  'client.post',
  'http.post',
  'ofetch',
  '$fetch',
  'this.http.post',
  'this.client.post',
  'api.post',
]);

function hasSpec(fv: FileView, ...names: string[]): boolean {
  for (const s of fv.specs) if (names.some(n => s === n || s.startsWith(n + '/'))) return true;
  return false;
}

const hasSpecPrefix = (fv: FileView, prefix: string): boolean => [...fv.specs].some(s => s.startsWith(prefix));

// ---- regexes over the argument text. They produce booleans; the text itself is dropped afterwards. ----
const CLASSIFY_OUTPUT =
  /\b(classif\w*|categor\w*|label\w*|sentiment|intent|route the|routing|yes or no|true or false|one word|single word|respond with only|reply with only|answer with only|score from)\b/i;
const CLASSIFY_TASK =
  /\b(classif\w*|categor\w*|label\w*|sentiment|intent|routing|yes or no|true or false|one word|single word|respond with only|reply with only)\b/i;
export const CLASSIFY_OUTPUT_RE = CLASSIFY_OUTPUT;
export const CLASSIFY_TASK_RE = CLASSIFY_TASK;
const HISTORY =
  /\.\.\.\s*(history|messages|thread|conversation)|\b(messages|contents?)\s*[:=]\s*(history|thread|conversation|all_?[mM]essages|transcript)\b|JSON\.stringify\(\s*(thread|history|doc)/;
const STRUCTURED =
  /\b(response_format|responseSchema|response_schema|response_mime_type|responseMimeType|json_schema|zodResponseFormat|tool_choice|Output\.object|jsonMode)\b/;
const CACHE_CFG = /cache_control|cachedContent|cacheControl/;
const DIFFICULTY =
  /\b(isComplex|isSimple|isHard|isEasy|complexity|difficulty|escalat\w*|needsReasoning|simpleQuery|hardQuery|easyQuery|complexQuery)\b/i;
const TIMEOUT_ARGS = /\b(?:timeout|request_timeout|requestTimeout|signal|abortSignal)\s*[:=]|AbortSignal\.timeout/;
const CLIENT_TIMEOUT = /\b(?:OpenAI|Anthropic|AsyncOpenAI|AsyncAnthropic)\s*\([^)]*\btimeout\b/s;
const RETRY = /\b(maxRetries|max_retries|retry|retries|backoff|tenacity)\b/i;

function sig(text: string): string {
  return createHash('sha1').update(text.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 12);
}

function classify(
  node: ts.CallExpression | ts.NewExpression,
  fv: FileView,
  args: Located<ts.ObjectLiteralExpression> | null,
  r: Resolver,
): Match | null {
  const callee = unwrap(node.expression);
  const p = calleePath(callee);
  const argsHaveModel = !!args && !!r.prop(args, ['model', 'model_name', 'modelName', 'modelId']);

  if (ts.isNewExpression(node)) {
    const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
    if (/^(?:Azure)?Chat[A-Z]\w*$/.test(name) && (hasSpecPrefix(fv, '@langchain/') || hasSpec(fv, 'langchain'))) {
      const base = name.replace(/^(?:Azure)?Chat/, '');
      const provider = /^OpenAI$/.test(base)
        ? 'OpenAI (LangChain)'
        : /^Anthropic$/.test(base)
          ? 'Anthropic (LangChain)'
          : /^Google/.test(base)
            ? 'Google (LangChain)'
            : `${base} (LangChain)`;
      return { provider, api: 'chat model', kind: 'ctor', name };
    }
    return null;
  }

  // OpenAI SDK and compatible SDKs
  const openaiEvidence = OPENAI_COMPAT_PKGS.some(s => hasSpec(fv, s)) || argsHaveModel;
  if (/(?:^|\.)chat\.completions\.(?:create|parse|stream)$/.test(p) && openaiEvidence)
    return { provider: 'OpenAI', api: 'chat.completions', kind: 'sdk', name: p };
  if (/(?:^|\.)responses\.(?:create|stream|parse)$/.test(p) && openaiEvidence)
    return { provider: 'OpenAI', api: 'responses', kind: 'sdk', name: p };
  if (/(?:^|\.)embeddings\.create$/.test(p) && openaiEvidence) return { provider: 'OpenAI', api: 'embeddings', kind: 'sdk', name: p };

  // Anthropic
  const m = /(?:^|\.)messages\.(create|stream)$/.exec(p);
  if (m) {
    const evidence =
      hasSpec(fv, '@anthropic-ai/sdk', '@anthropic-ai/bedrock-sdk', '@anthropic-ai/vertex-sdk', 'anthropic') ||
      /anthropic/i.test(fv.file.text);
    const looksLikeLlm = !!args && !!r.deepProp(args, ['model', 'max_tokens', 'maxTokens']);
    if (evidence && looksLikeLlm)
      return { provider: 'Anthropic', api: m[1] === 'stream' ? 'messages (stream)' : 'messages', kind: 'sdk', name: p };
    return null;
  }

  // Google
  const g = /(?:^|\.)(generateContent|generateContentStream)$/.exec(p);
  if (g) {
    const evidence =
      hasSpecPrefix(fv, '@google/') || hasSpec(fv, 'firebase', '@firebase', 'google') || /genai|generativeai/i.test(fv.file.text);
    if (evidence)
      return {
        provider: 'Google',
        api: 'generateContent',
        kind: /(?:^|\.)models\.generateContent/.test(p) ? 'sdk' : 'google-model',
        name: p,
      };
    return null;
  }

  // Vercel AI SDK: the called name must be bound from the `ai` package
  if (ts.isIdentifier(callee) || (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression))) {
    const fnName = ts.isIdentifier(callee) ? callee.text : (callee as ts.PropertyAccessExpression).name.text;
    const root = ts.isIdentifier(callee) ? callee.text : ((callee as ts.PropertyAccessExpression).expression as ts.Identifier).text;
    const b = fv.imports.get(root);
    // `import { embedMany as many } from 'ai'` binds `many` to the imported name; `import * as ai` needs `ai.embedMany`.
    const fromAi = !!b && (b.spec === 'ai' || b.spec.startsWith('ai/')) && (ts.isIdentifier(callee) ? true : b.imported === '*');
    const originalName = ts.isIdentifier(callee) && b ? b.imported : fnName;
    if (fromAi && AI_FUNCS.has(originalName)) return { provider: 'Vercel AI SDK', api: originalName, kind: 'sdk', name: originalName };
    if (fromAi && AI_EMBED.has(originalName) && args)
      return { provider: 'Vercel AI SDK', api: originalName, kind: 'sdk', name: originalName };
  }

  if (/(?:^|\.)litellm\.a?completion$/.test(p)) return { provider: 'LiteLLM', api: 'completion', kind: 'sdk', name: p };

  // Raw HTTP to a provider (or a self-hosted OpenAI-compatible path)
  if (HTTP_FUNCS.has(p)) return { provider: 'HTTP', api: 'raw request', kind: 'http', name: p };
  return null;
}

/* ---------------- detection ---------------- */

export async function detectInFile(file: SourceFile, resolver: Resolver, ctx: AstContext): Promise<RawSite[]> {
  void ctx;
  const fv =
    resolver.view(file.path) ??
    (() => {
      const v = parseFile(file);
      resolver.register(v);
      return v;
    })();
  const out: RawSite[] = [];
  const nodes: (ts.CallExpression | ts.NewExpression)[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) nodes.push(n);
    ts.forEachChild(n, visit);
  };
  visit(fv.sf);

  const clientTimeout = CLIENT_TIMEOUT.test(file.text);
  const fileRetry = RETRY.test(file.text);
  const baseUrlProvider = await baseUrlProviderOf(fv, resolver);

  for (const node of nodes) {
    // Fast reject: an LLM call has some argument or a known callee shape
    const argNodes = node.arguments ? [...node.arguments] : [];
    const first = argNodes[0] ? resolver.asObject(argNodes[0], fv) : null;
    const rawMatch = classify(node, fv, first, resolver);
    if (!rawMatch) continue;
    const site = await buildSite(node, rawMatch, fv, resolver, { clientTimeout, fileRetry, baseUrlProvider });
    if (site) out.push(site);
  }
  return out;
}

async function baseUrlProviderOf(fv: FileView, r: Resolver): Promise<string | null> {
  const found: string[] = [];
  const pending: Promise<void>[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isNewExpression(n) && n.arguments?.[0]) {
      const o = r.asObject(n.arguments[0], fv);
      const b = o ? r.prop(o, ['baseURL', 'baseUrl', 'base_url', 'basePath']) : null;
      if (b)
        pending.push(
          r.string(b.node, b.fv).then(v => {
            if (v) found.push(v.text);
          }),
        );
    }
    ts.forEachChild(n, visit);
  };
  visit(fv.sf);
  await Promise.all(pending);
  for (const url of found) {
    const p = providerForUrl(url) ?? compatProvider(url);
    if (p) return p;
  }
  return null;
}

interface FileFlags {
  clientTimeout: boolean;
  fileRetry: boolean;
  baseUrlProvider: string | null;
}

async function buildSite(
  node: ts.CallExpression | ts.NewExpression,
  m: Match,
  fv: FileView,
  r: Resolver,
  flags: FileFlags,
): Promise<RawSite | null> {
  const sf = fv.sf;
  const argNodes = node.arguments ? [...node.arguments] : [];
  const argsText = argNodes.map(a => a.getText(sf)).join(',\n');
  let provider = m.provider;
  let api = m.api;

  // The object literal that carries model / max_tokens / system / messages / tools / stream
  let req: Located<ts.ObjectLiteralExpression> | null = null;
  let extraOptions: Located<ts.ObjectLiteralExpression> | null = null;
  const arg0 = argNodes[0] ? r.asObject(argNodes[0], fv) : null;
  const arg1 = argNodes[1] ? r.asObject(argNodes[1], fv) : null;
  if (m.kind === 'http') {
    let urlExpr: ts.Expression | null = argNodes[0] ?? null;
    if (arg0) {
      const u = r.prop(arg0, ['url']);
      urlExpr = u ? u.node : null;
    }
    const url = urlExpr ? await r.string(urlExpr, fv) : null;
    const httpUrl = url?.text ?? null;
    const known = httpUrl ? providerForUrl(httpUrl) : null;
    if (!known && !(httpUrl && LLM_PATH.test(httpUrl.replace(/\{\{[^}]*\}\}/g, '')))) return null;
    // fetch(url, { body: JSON.stringify({...}) })   axios.post(url, {...})   axios({ url, data })
    const bag =
      m.name === 'fetch' || m.name === 'ofetch' || m.name === '$fetch'
        ? arg1
        : m.name === 'axios' || m.name === 'axios.request'
          ? arg0
          : arg1;
    if (bag) {
      const body = r.prop(bag, ['body', 'json', 'data']);
      const o = body ? r.asObject(body.node, body.fv) : null;
      req = o ?? bag;
      extraOptions = bag;
    }
    provider =
      known ??
      compatProvider(httpUrl ?? '') ??
      compatProvider(fv.file.text) ??
      (/anthropic|v1\/messages/.test(httpUrl ?? '') ? 'Anthropic' : /googleapis/.test(httpUrl ?? '') ? 'Google' : 'OpenAI-compatible');
  } else {
    req = arg0;
    extraOptions = arg1;
    if (provider === 'OpenAI') {
      if (hasSpec(fv, 'groq-sdk')) provider = 'Groq';
      else {
        const c = flags.baseUrlProvider ?? compatProvider(fv.file.text);
        if (c) provider = c;
      }
    } else if (provider === 'Vercel AI SDK') {
      const c = compatProvider(fv.file.text);
      if (c) provider = `${c} (AI SDK)`;
    }
  }

  // ---- model ----
  let model: { value: string; how: ModelResolution } = { value: 'dynamic', how: 'dynamic' };
  const modelProp = req ? r.deepProp(req, ['model', 'model_name', 'modelName']) : null;
  if (modelProp) model = await r.model(modelProp.node, modelProp.fv);
  let googleCfg: Located<ts.ObjectLiteralExpression> | null = null;
  if (m.provider === 'Google' || m.kind === 'google-model') {
    googleCfg = findGetGenerativeModel(node, fv, r);
    if (model.how === 'dynamic' && googleCfg) {
      const mp = r.prop(googleCfg, ['model', 'model_name']);
      if (mp) model = await r.model(mp.node, mp.fv);
    }
  }
  if (model.how === 'dynamic' && m.kind === 'sdk' && m.provider === 'Google' && !modelProp) {
    // No model on the call: the Google client may have been created elsewhere in the file.
    const any = findAnyGetGenerativeModel(fv, r);
    const mp = any ? r.prop(any, ['model', 'model_name']) : null;
    if (mp) model = await r.model(mp.node, mp.fv);
  }

  // ---- numeric and boolean options ----
  let maxTokens: number | null = null;
  for (const bag of [req, googleCfg]) {
    if (!bag || maxTokens !== null) continue;
    const mt = r.deepProp(bag, [
      'max_tokens',
      'maxTokens',
      'max_output_tokens',
      'max_completion_tokens',
      'maxOutputTokens',
      'maxCompletionTokens',
      'max_new_tokens',
    ]);
    if (mt) maxTokens = await r.number(mt.node, mt.fv);
  }
  const streamProp = req ? r.prop(req, ['stream']) : null;
  const streaming = (streamProp ? unwrap(streamProp.node).kind === ts.SyntaxKind.TrueKeyword : false) || /stream/i.test(m.name);
  const tools = !!(req && r.deepProp(req, ['tools'])) || !!(googleCfg && r.prop(googleCfg, ['tools']));
  const hasTimeout =
    TIMEOUT_ARGS.test(argsText) || flags.clientTimeout || !!(extraOptions && r.prop(extraOptions, ['timeout', 'signal', 'abortSignal']));
  const officialSdk = ['OpenAI', 'Anthropic', 'Groq'].includes(provider) && m.kind !== 'http';
  const hasRetry = officialSdk || flags.fileRetry;

  // ---- system prompt ----
  const scopeNode = enclosingNamedFunction(node) ?? fv.sf;
  const prompt = await systemPromptOf(req, googleCfg, scopeNode, fv, r);

  // ---- user content signature ----
  let userText: string | null = null;
  if (req) {
    const up = r.prop(req, ['prompt']);
    if (up) userText = up.node.getText(up.fv.sf);
    if (!userText) {
      const arr = await messageArray(req, r);
      for (const el of arr) {
        const o = r.asObject(el, req.fv);
        const role = o ? await roleOf(o, r) : null;
        const c = o && role === 'user' ? r.prop(o, ['content']) : null;
        if (c) {
          userText = c.node.getText(c.fv.sf);
          break;
        }
      }
    }
  }

  const scopeText = scopeNode.getText(sf);
  const promptText = prompt?.text ?? '';
  const isEmbed = /embed/i.test(api);
  void isEmbed;
  api = m.provider === 'Vercel AI SDK' ? m.api : api;

  return {
    provider,
    api,
    line: lineOf(sf, node.getStart(sf)),
    lines: linesOf(sf, node),
    model,
    maxTokens,
    streaming,
    tools,
    hasTimeout,
    hasRetry,
    systemPrompt: prompt
      ? { text: prompt.text, tokens: estimateTokens(prompt.text), tokensEstimated: true, source: prompt.source, static: prompt.static }
      : null,
    promptOrigin: prompt?.origin ?? null,
    inLoop: isInLoopAst(node),
    fnName: functionNameOf(node),
    args: {
      classifyOutput: CLASSIFY_OUTPUT.test(argsText) || CLASSIFY_OUTPUT.test(promptText),
      classifyTask: CLASSIFY_TASK.test(argsText) || CLASSIFY_TASK.test(promptText),
      cacheConfigured: CACHE_CFG.test(argsText),
      historyPassed: HISTORY.test(argsText),
      structuredOutputConfigured:
        STRUCTURED.test(argsText) || (m.provider === 'Vercel AI SDK' && /^(?:generate|stream)Object$/.test(m.api)),
      userContentSig: userText ? sig(userText) : null,
    },
    scope: {
      parsesJson: /\bJSON\.parse\s*\(/.test(scopeText),
      difficultySignal: DIFFICULTY.test(scopeText),
      cacheConfigured: CACHE_CFG.test(scopeText),
    },
    detector: 'typescript-ast',
  };
}

function findGetGenerativeModel(
  node: ts.CallExpression | ts.NewExpression,
  fv: FileView,
  r: Resolver,
): Located<ts.ObjectLiteralExpression> | null {
  if (!ts.isCallExpression(node)) return null;
  const callee = unwrap(node.expression);
  if (!ts.isPropertyAccessExpression(callee)) return null;
  let recv = unwrap(callee.expression);
  if (ts.isIdentifier(recv)) {
    const d = r.lookupIdent(recv.text, recv, fv);
    if (d && d !== 'param') recv = unwrap(d.node);
  }
  if (ts.isCallExpression(recv) && /(?:^|\.)getGenerativeModel$/.test(calleePath(recv.expression)) && recv.arguments[0])
    return r.asObject(recv.arguments[0], fv);
  return null;
}

function findAnyGetGenerativeModel(fv: FileView, r: Resolver): Located<ts.ObjectLiteralExpression> | null {
  let found: Located<ts.ObjectLiteralExpression> | null = null;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(n) && /(?:^|\.)getGenerativeModel$/.test(calleePath(n.expression)) && n.arguments[0])
      found = r.asObject(n.arguments[0], fv);
    ts.forEachChild(n, visit);
  };
  visit(fv.sf);
  return found;
}

/* ---------------- prompts ---------------- */

const SYSTEM_KEYS = ['system', 'instructions', 'systemInstruction', 'system_instruction', 'system_prompt', 'systemPrompt'];

async function roleOf(o: Located<ts.ObjectLiteralExpression>, r: Resolver): Promise<string | null> {
  const p = r.prop(o, ['role']);
  const v = p ? await r.string(p.node, p.fv) : null;
  return v ? v.text : null;
}

async function messageArray(req: Located<ts.ObjectLiteralExpression>, r: Resolver): Promise<ts.Expression[]> {
  const p = r.deepProp(req, ['messages', 'input', 'contents', 'history']);
  const arr = p ? r.asArray(p.node, p.fv) : null;
  return arr ? [...arr.node.elements] : [];
}

type Prompt = StrRes;

/** Text of a prompt container: a string, `{ text }`, `{ parts: [{ text }] }`, or an array of those. */
async function promptFromContainer(expr: ts.Expression, fv: FileView, r: Resolver, depth = 0): Promise<Prompt | null> {
  if (depth > 3) return null;
  const e = unwrap(expr);
  if (ts.isArrayLiteralExpression(e)) {
    const parts: Prompt[] = [];
    for (const el of e.elements) {
      const p = ts.isSpreadElement(el) ? null : await promptFromContainer(el, fv, r, depth + 1);
      if (p) parts.push(p);
    }
    if (!parts.length) return null;
    return { ...parts[0], text: parts.map(p => p.text).join('\n'), static: parts.every(p => p.static) };
  }
  if (ts.isObjectLiteralExpression(e)) {
    const o: Located<ts.ObjectLiteralExpression> = { node: e, fv };
    const t = r.prop(o, ['text', 'content', 'parts']);
    return t ? promptFromContainer(t.node, t.fv, r, depth + 1) : null;
  }
  if (ts.isIdentifier(e)) {
    // A const holding an object or array container
    const d = r.lookupIdent(e.text, e, fv);
    if (d && d !== 'param') {
      const inner = unwrap(d.node);
      if (ts.isArrayLiteralExpression(inner) || ts.isObjectLiteralExpression(inner)) return promptFromContainer(inner, d.fv, r, depth + 1);
    }
  }
  return r.string(e, fv);
}

async function systemPromptOf(
  req: Located<ts.ObjectLiteralExpression> | null,
  googleCfg: Located<ts.ObjectLiteralExpression> | null,
  scope: ts.Node,
  fv: FileView,
  r: Resolver,
): Promise<Prompt | null> {
  for (const bag of [req, googleCfg]) {
    if (!bag) continue;
    const p = r.deepProp(bag, SYSTEM_KEYS);
    if (p) {
      const v = await promptFromContainer(p.node, p.fv, r);
      if (v && v.text.trim()) return v;
    }
  }
  if (req) {
    for (const el of await messageArray(req, r)) {
      const v = await systemFromNode(el, fv, r);
      if (v) return v;
    }
  }
  // Messages built elsewhere: the enclosing function first, then the whole file
  for (const root of [scope, fv.sf]) {
    let found: Prompt | null = null;
    const pending: Promise<void>[] = [];
    const visit = (n: ts.Node): void => {
      if (found) return;
      pending.push(
        systemFromNode(n, fv, r).then(v => {
          if (v && !found) found = v;
        }),
      );
      ts.forEachChild(n, visit);
    };
    visit(root);
    // Source order matters; resolve in order rather than racing
    for (const p of pending) await p;
    if (found) return found;
  }
  return null;
}

/** `{ role: "system", content: X }`, `new SystemMessage(X)`, `["system", X]`. */
async function systemFromNode(n: ts.Node, fv: FileView, r: Resolver): Promise<Prompt | null> {
  if (ts.isObjectLiteralExpression(n)) {
    const o: Located<ts.ObjectLiteralExpression> = { node: n, fv };
    const role = await roleOf(o, r);
    if (role === 'system' || role === 'developer') {
      const c = r.prop(o, ['content', 'text']);
      const v = c ? await promptFromContainer(c.node, c.fv, r) : null;
      if (v && v.text.trim()) return v;
    }
  } else if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'SystemMessage' && n.arguments?.[0]) {
    const a = unwrap(n.arguments[0]);
    const v = ts.isObjectLiteralExpression(a) ? await promptFromContainer(a, fv, r) : await promptFromContainer(a, fv, r);
    if (v && v.text.trim()) return v;
  } else if (ts.isArrayLiteralExpression(n) && n.elements.length === 2) {
    const [a, b] = n.elements;
    if (ts.isStringLiteralLike(a) && a.text === 'system') {
      const v = await promptFromContainer(b, fv, r);
      if (v && v.text.trim()) return v;
    }
  }
  return null;
}

/* ---------------- entry point ---------------- */

/** Creates a detector that keeps parsed files and import resolution caches across files. */
export function createAstDetector(ctx: AstContext): { detect(file: SourceFile): Promise<RawSite[]> } {
  const resolver = new Resolver(ctx);
  return { detect: file => detectInFile(file, resolver, ctx) };
}
