import type { CallSite, Confidence, Diff, Finding, GraphEdge, GraphNode, Severity } from '../../../lib/types';
import type { Structure } from '../../engine/parse';
import type { SourceFile } from '../../engine/source';
import { buildTaint, collectFacts, parseJs, type FileFacts, type Taint, type ts } from '../ast';
import { lineIndex } from '../../engine/text';
import { maskSource, type Masked, type MaskLang, type StringToken } from './mask';
import { redactSecrets } from '../redact';

export type Lang = MaskLang;

/** Input of the whole engine. Same shape as the historical `RuleContext` of `server/engine/risk/rules.ts`. */
export interface RuleContext {
  files: SourceFile[];
  structure: Structure;
  nodes: GraphNode[];
  edges: GraphEdge[];
  sites: CallSite[];
}

export interface AstView {
  sf: ts.SourceFile;
  facts: FileFacts;
  taint: Taint;
}

/** One analysed file with its lexical views. Built once and shared by every rule. */
export interface FileView {
  file: SourceFile;
  lang: Lang;
  text: string;
  lines: string[];
  /** Comments blanked, strings kept. Same offsets and line numbers as `text`. */
  code: string;
  codeLines: string[];
  /** Comments and string contents blanked. */
  skeleton: string;
  skelLines: string[];
  strings: StringToken[];
  lineOf(offset: number): number;
  /** TypeScript AST for JS/TS files, null for Python or unparsable input. Computed on first use. */
  ast(): AstView | null;
}

export interface SecurityContext extends RuleContext {
  views: FileView[];
}

export interface SecurityRule {
  /** ARC-SEC-0xx, ARC-LLM-0xx or ARC-REL-0xx. Stable public identifier. */
  id: string;
  /** Short slug kept in `Finding.rule` (existing fixtures and feedback refer to it). */
  slug: string;
  title: string;
  category: string;
  cwe?: string;
  languages: Lang[];
  check(ctx: SecurityContext): Finding[];
}

export function languageOf(file: SourceFile): Lang | null {
  if (file.language === 'Python') return 'py';
  if (file.language === 'TypeScript' || file.language === 'JavaScript') return 'js';
  return null;
}

export function makeView(file: SourceFile, lang: Lang): FileView {
  const masked: Masked = maskSource(file.text, lang);
  const idx = lineIndex(file.text);
  let ast: AstView | null | undefined;
  return {
    file,
    lang,
    text: file.text,
    lines: file.text.split('\n'),
    code: masked.code,
    codeLines: masked.code.split('\n'),
    skeleton: masked.skeleton,
    skelLines: masked.skeleton.split('\n'),
    strings: masked.strings,
    lineOf: o => idx.lineOf(o),
    ast() {
      if (ast !== undefined) return ast;
      const sf = lang === 'js' && file.text.length <= 600_000 ? parseJs(file.path, file.text) : null;
      ast = sf ? { sf, facts: collectFacts(sf), taint: buildTaint(sf) } : null;
      return ast;
    },
  };
}

export interface Hit {
  line: number;
  endLine?: number;
  kind: 'confirmed' | 'potential';
  severity: Severity;
  confidence: Confidence;
  title: string;
  why: string;
  remediation: string;
  cwe?: string;
  fix?: Diff;
  note?: string;
  /** Overrides the default evidence (the trimmed source lines of the hit). Must still occur in the file after secret masking. */
  evidence?: string[];
}

/** Builds a finding for a rule. `id` is assigned by the engine. */
export function toFinding(rule: SecurityRule, view: FileView, h: Hit): Finding {
  const end = Math.max(h.line, h.endLine ?? h.line);
  const evidence = (h.evidence ?? view.lines.slice(h.line - 1, end).map(l => l.trim())).map(redactSecrets);
  return {
    id: '',
    rule: rule.slug,
    ruleId: rule.id,
    kind: h.kind,
    title: h.title,
    severity: h.severity,
    confidence: h.confidence,
    category: rule.category,
    source: 'rule',
    file: view.file.path,
    lines: [h.line, end],
    evidence,
    why: h.why,
    remediation: h.remediation,
    cwe: h.cwe ?? rule.cwe,
    ...(h.fix ? { fix: h.fix } : {}),
    ...(h.note ? { note: h.note } : {}),
  };
}

/** Defines a rule that looks at each file of its languages separately. */
export function perFileRule(meta: Omit<SecurityRule, 'check'>, scan: (view: FileView, emit: (h: Hit) => void) => void): SecurityRule {
  const rule: SecurityRule = {
    ...meta,
    check(ctx) {
      const out: Finding[] = [];
      for (const v of ctx.views) {
        if (!meta.languages.includes(v.lang)) continue;
        scan(v, h => out.push(toFinding(rule, v, h)));
      }
      return out;
    },
  };
  return rule;
}

/** Splits `a, b(c, d), [e, f]` at top-level commas of a skeleton-aligned argument string. */
export function splitArgs(skel: string, raw: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < skel.length; i++) {
    const c = skel[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      out.push(raw.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = raw.slice(start).trim();
  if (last) out.push(last);
  return out;
}

export interface PyCall {
  name: string;
  line: number;
  endLine: number;
  /** Raw argument text (comments blanked, strings kept) and the same range in the skeleton. */
  args: string[];
  argsSkel: string[];
  /** Offset of the start of the call expression in the file. */
  start: number;
  end: number;
}

/** Every call `name(...)` in a Python file whose dotted name matches `names`. Bracket matching runs on the skeleton. */
export function pyCalls(v: FileView, names: RegExp): PyCall[] {
  const out: PyCall[] = [];
  const re = /(?<![\w.])([A-Za-z_][\w]*(?:\.[A-Za-z_]\w*)*)\s*\(/g;
  for (const m of v.skeleton.matchAll(re)) {
    if (!names.test(m[1])) continue;
    if (/\b(?:def|class)\s+$/.test(v.skeleton.slice(Math.max(0, m.index - 12), m.index))) continue; // a definition, not a call
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let i = open; i < v.skeleton.length; i++) {
      const c = v.skeleton[i];
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') {
        depth--;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    if (close < 0 || close - open > 20_000) continue;
    const rawArgs = v.code.slice(open + 1, close);
    const skelArgs = v.skeleton.slice(open + 1, close);
    out.push({
      name: m[1],
      line: v.lineOf(m.index),
      endLine: v.lineOf(close),
      args: splitArgs(skelArgs, rawArgs),
      argsSkel: splitArgs(skelArgs, skelArgs),
      start: m.index,
      end: close + 1,
    });
  }
  return out;
}

/** Value text of keyword argument `name=` among call arguments, or null. */
export function kwarg(args: string[], name: string): string | null {
  for (const a of args) {
    const m = new RegExp(`^${name}\\s*=(?!=)\\s*([\\s\\S]*)$`).exec(a);
    if (m) return m[1].trim();
  }
  return null;
}

/** A Python expression that is exactly one plain (non f-) string literal. */
export function isPyStringLiteral(expr: string): boolean {
  return /^(?:[rRbBuU]{0,2})(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')$/.test(expr.trim());
}

const MAX_TAINTED = 500;
const PY_REQUEST =
  /\brequest\.(?:args|form|json|values|data|files|headers|cookies|GET|POST|query_params|path_params|view_args|get_json)\b|\brequest\.(?:get_json|json)\(/;

/** Names assigned (directly or transitively) from a request object anywhere in the file. */
export function pyTaintedNames(v: FileView): Set<string> {
  const set = new Set<string>();
  const assigns = [...v.skeleton.matchAll(/^[ \t]*([A-Za-z_]\w*(?:[ \t]*,[ \t]*[A-Za-z_]\w*)*)[ \t]*=(?!=)[ \t]*(.+)$/gm)].slice(0, 5000);
  for (let pass = 0; pass < 3; pass++) {
    const known = nameRegex(set);
    for (const a of assigns) {
      const rhsRaw = v.code.slice(a.index + a[0].length - a[2].length, a.index + a[0].length);
      if (!PY_REQUEST.test(rhsRaw) && !(known && known.test(a[2]))) continue;
      for (const nm of a[1].split(',')) if (set.size < MAX_TAINTED) set.add(nm.trim());
    }
  }
  return set;
}

/** One alternation for all names, so a lookup costs one regex test however many names are tainted. */
function nameRegex(names: Set<string>): RegExp | null {
  if (!names.size) return null;
  return new RegExp(String.raw`(?<![\w.])(?:${[...names].join('|')})(?!\w)`);
}

const regexCache = new WeakMap<Set<string>, { size: number; re: RegExp | null }>();

export function pyExprTainted(expr: string, tainted: Set<string>): boolean {
  if (PY_REQUEST.test(expr)) return true;
  let c = regexCache.get(tainted);
  if (!c || c.size !== tainted.size) {
    c = { size: tainted.size, re: nameRegex(tainted) };
    regexCache.set(tainted, c);
  }
  return c.re ? c.re.test(expr) : false;
}
