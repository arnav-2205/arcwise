// The LLM-safety and reliability rules that existed before the rule framework (ARC-LLM-xxx, ARC-REL-xxx).
// Behaviour is unchanged: same triggers, same severities, same line numbers. They now also carry ruleId, kind and remediation.
import type { Finding } from '../../../lib/types';
import { enclosingFunction } from '../../engine/parse';
import type { SourceFile } from '../../engine/source';
import { indentOf, matchBracket } from '../../engine/text';
import { perFileRule, toFinding, type Hit, type SecurityContext, type SecurityRule } from './types';

const linesOf = (f: SourceFile): string[] => f.text.split('\n');
const slice = (f: SourceFile, a: number, b: number): string[] => linesOf(f).slice(a - 1, b);

function insideTry(f: SourceFile, line: number): boolean {
  const lines = linesOf(f);
  if (f.language === 'Python') {
    let min = indentOf(lines[line - 1]);
    for (let i = line - 2; i >= 0; i--) {
      const l = lines[i];
      if (!l.trim()) continue;
      const ind = indentOf(l);
      if (ind < min) {
        if (/^\s*try\s*:/.test(l)) return true;
        if (/^\s*(async\s+)?def\b/.test(l)) return false;
        min = ind;
      }
    }
    return false;
  }
  const at = lines.slice(0, line - 1).join('\n').length;
  for (const m of f.text.slice(0, at).matchAll(/\btry\s*\{/g)) {
    const open = m.index + m[0].length - 1;
    const close = matchBracket(f.text, open);
    if (close > at) return true;
  }
  return false;
}

/** A rule that works from the detected LLM call sites. */
function siteRule(
  meta: Omit<SecurityRule, 'check' | 'languages'>,
  scan: (ctx: SecurityContext, emitFor: (file: SourceFile, h: Hit) => void) => void,
): SecurityRule {
  const rule: SecurityRule = {
    ...meta,
    languages: ['js', 'py'],
    check(ctx) {
      const out: Finding[] = [];
      const views = new Map(ctx.views.map(v => [v.file.path, v]));
      scan(ctx, (file, h) => {
        const v = views.get(file.path);
        if (v) out.push(toFinding(rule, v, h));
      });
      return out;
    },
  };
  return rule;
}

export const llmNoMaxTokens = siteRule(
  {
    id: 'ARC-LLM-001',
    slug: 'llm-no-max-tokens',
    title: 'LLM call without an output limit',
    category: 'LLM cost and safety',
    cwe: 'CWE-770',
  },
  (ctx, emit) => {
    const byPath = new Map(ctx.files.map(f => [f.path, f]));
    for (const s of ctx.sites) {
      const f = byPath.get(s.file);
      if (!f || s.maxTokens != null || /embed/i.test(s.api)) continue;
      const lines = linesOf(f);
      const head = lines.slice(s.lines[0] - 1, Math.min(s.lines[1], s.lines[0] + 2)).map(l => l.trim());
      emit(f, {
        line: s.lines[0],
        endLine: s.lines[0] + head.length - 1,
        evidence: head,
        // arguments spread in from elsewhere may set the limit
        kind: s.argsText && /\.\.\./.test(s.argsText) ? 'potential' : 'confirmed',
        severity: 'medium',
        confidence: 'high',
        title: `LLM call in ${s.fn} has no output limit`,
        why: 'One unusual input can produce a very long, slow and expensive answer.',
        remediation: 'Set max_tokens (or max_output_tokens) to the longest answer the feature needs.',
        fix: { del: [], add: [f.language === 'Python' ? '    max_tokens=600,' : '    max_tokens: 600,'] },
      });
    }
  },
);

export const llmUnvalidatedJson = siteRule(
  {
    id: 'ARC-LLM-002',
    slug: 'llm-unvalidated-json',
    title: 'Model output parsed without validation',
    category: 'LLM output',
    cwe: 'CWE-20',
  },
  (ctx, emit) => {
    const byPath = new Map(ctx.files.map(f => [f.path, f]));
    for (const s of ctx.sites) {
      const f = byPath.get(s.file);
      if (!f) continue;
      const lines = linesOf(f);
      const fn = enclosingFunction(ctx.structure.functions.get(f.path) ?? [], s.lines[0]);
      const winEnd = Math.min(lines.length, Math.max(fn?.lines[1] ?? 0, s.lines[1] + 25));
      const window = lines.slice(s.lines[1] - 1, winEnd);
      const parseAt = window.findIndex(l => /\bJSON\.parse\s*\(|\bjson\.loads\s*\(/.test(l));
      if (
        parseAt < 0 ||
        window.some(l =>
          /\b\w*Schema\.(safe)?[pP]arse|\bz\.\w+\(|\.safeParse\(|model_validate|parse_obj|\bvalidate\(|ajv|TypeAdapter/.test(l),
        )
      )
        continue;
      const ln = s.lines[1] + parseAt;
      emit(f, {
        line: ln,
        // validation might live in a caller
        kind: 'potential',
        severity: 'high',
        confidence: 'high',
        title: 'Model output parsed without checking its shape',
        why: 'Models sometimes add text around JSON or rename a field. Parsing then throws, or returns data the next step does not expect.',
        remediation: 'Validate the parsed value against a schema (zod, pydantic) and handle the failure path.',
        fix: {
          del: [lines[ln - 1].trim()],
          add: [f.language === 'Python' ? 'out = Output.model_validate_json(raw)' : 'const out = OutputSchema.parse(JSON.parse(raw));'],
        },
      });
    }
  },
);

export const llmNoErrorHandling = siteRule(
  { id: 'ARC-LLM-003', slug: 'llm-no-error-handling', title: 'LLM call without error handling', category: 'Reliability', cwe: 'CWE-755' },
  (ctx, emit) => {
    const byPath = new Map(ctx.files.map(f => [f.path, f]));
    for (const s of ctx.sites) {
      const f = byPath.get(s.file);
      if (!f) continue;
      const lines = linesOf(f);
      if (insideTry(f, s.lines[0]) || /\.catch\s*\(/.test(lines.slice(s.lines[0] - 1, s.lines[1] + 1).join('\n'))) continue;
      const head = lines.slice(s.lines[0] - 1, Math.min(s.lines[1], s.lines[0] + 2)).map(l => l.trim());
      emit(f, {
        line: s.lines[0],
        endLine: s.lines[0] + head.length - 1,
        evidence: head,
        // a caller may handle the exception
        kind: 'potential',
        severity: 'medium',
        confidence: 'medium',
        title: `LLM call in ${s.fn} has no error handling`,
        why: 'Rate limits, timeouts and provider outages surface as exceptions here. Unless a caller handles them, the whole request fails.',
        remediation: 'Wrap the call in try/catch (or handle the rejection) and return a useful fallback or error.',
      });
    }
  },
);

export const emptyCatch = perFileRule(
  {
    id: 'ARC-REL-001',
    slug: 'empty-catch',
    title: 'Error caught and ignored',
    category: 'Error handling',
    cwe: 'CWE-390',
    languages: ['js', 'py'],
  },
  (v, emit) => {
    const f = v.file;
    if (f.isTest) return;
    const common = {
      kind: 'confirmed' as const,
      severity: 'low' as const,
      confidence: 'high' as const,
      remediation: 'Log the error and either rethrow it or return an explicit fallback.',
    };
    if (v.lang === 'js') {
      for (const m of f.text.matchAll(/catch\s*(\([^)]*\))?\s*\{\s*\}/g)) {
        if (!v.code.startsWith('catch', m.index)) continue; // inside a comment or string
        const a = v.lineOf(m.index);
        const b = v.lineOf(m.index + m[0].length - 1);
        emit({
          ...common,
          line: a,
          endLine: b,
          title: 'Error caught and ignored',
          why: 'When this fails nobody finds out. The program carries on in a state nobody planned for.',
          fix: { del: slice(f, a, b).map(s => s.trim()), add: ['} catch (err) {', '  logger.error(err);', '  throw err;', '}'] },
        });
      }
      for (const m of f.text.matchAll(/\.catch\(\s*(\(\s*\w*\s*\)|\w+)\s*=>\s*\{\s*\}\s*\)/g)) {
        if (!v.code.startsWith('.catch', m.index)) continue;
        const a = v.lineOf(m.index);
        emit({
          ...common,
          line: a,
          title: 'Promise error ignored',
          why: 'The failure is silenced, so a broken step looks like a success.',
        });
      }
    } else {
      for (const m of f.text.matchAll(/^([ \t]*)except[^:\n]*:\s*\n[ \t]*pass\b/gm)) {
        if (!v.code.startsWith('except', m.index + m[1].length)) continue;
        const a = v.lineOf(m.index + m[1].length);
        const b = a + 1;
        emit({
          ...common,
          line: a,
          endLine: b,
          title: 'Exception caught and ignored',
          why: 'When this fails nobody finds out. The program carries on in a state nobody planned for.',
          fix: { del: slice(f, a, b).map(s => s.trim()), add: ['except Exception:', '    logger.exception("...")', '    raise'] },
        });
      }
    }
  },
);

export const httpNoTimeout = perFileRule(
  {
    id: 'ARC-REL-003',
    slug: 'http-no-timeout',
    title: 'HTTP request with no timeout',
    category: 'Reliability',
    cwe: 'CWE-400',
    languages: ['py'],
  },
  (v, emit) => {
    if (v.file.isTest) return;
    v.skelLines.forEach((l, i) => {
      const m = /\brequests\.(get|post|put|patch|delete|request)\s*\(/.exec(l);
      if (!m) return;
      const raw = v.lines[i];
      const lineStart = v.lines.slice(0, i).join('\n').length + (i ? 1 : 0);
      const at = lineStart + l.indexOf(m[0]) + m[0].length - 1;
      const end = matchBracket(v.text, at);
      const call = end > 0 ? v.text.slice(at, end) : raw;
      if (/\btimeout\s*=/.test(call)) return;
      emit({
        line: i + 1,
        kind: 'confirmed',
        severity: 'medium',
        confidence: 'high',
        title: 'HTTP request with no timeout',
        why: 'requests waits forever by default. One slow server can hang this worker.',
        remediation: 'Pass timeout=(connect, read), for example timeout=10.',
        fix: { del: [raw.trim()], add: [raw.trim().replace(/\)\s*$/, ', timeout=10)')] },
      });
    });
  },
);

export const floatingPromise: SecurityRule = {
  id: 'ARC-REL-002',
  slug: 'floating-promise',
  title: 'Async call without await',
  category: 'Async',
  cwe: 'CWE-252',
  languages: ['js'],
  check(ctx) {
    const out: Finding[] = [];
    const asyncNames = new Map<string, boolean>();
    for (const [, fns] of ctx.structure.functions)
      for (const fn of fns) asyncNames.set(fn.name, (asyncNames.get(fn.name) ?? true) && fn.async);
    for (const v of ctx.views) {
      if (v.file.isTest || v.lang !== 'js') continue;
      v.codeLines.forEach((l, i) => {
        const m = /^\s*(?:this\.)?((?:[A-Za-z_$][\w$]*\.)*([A-Za-z_$][\w$]*))\s*\(/.exec(l);
        if (!m || asyncNames.get(m[2]) !== true) return;
        if (/^\s*(await|return|void|yield|const|let|var|async|function|export)\b/.test(l) || /\.(then|catch|finally)\(/.test(l)) return;
        const prev = v.codeLines[i - 1]?.trim() ?? '';
        if (/[=(,?:[]$|\bawait$|=>$/.test(prev)) return; // continuation of an expression or array element
        if (/^\s*(async\s+)?\w+\s*\([^)]*\)\s*(:\s*[^{]+)?\{\s*$/.test(l)) return; // method declaration
        if (/\)\s*:\s*[^;{]+;\s*$/.test(l)) return; // interface or abstract method signature with a return type
        const trimmed = v.lines[i].trim();
        out.push(
          toFinding(floatingPromise, v, {
            line: i + 1,
            // the callee is matched by name across files
            kind: 'potential',
            severity: 'medium',
            confidence: 'medium',
            title: `${m[2]}() is called without await`,
            why: 'If it fails, the error is lost. The surrounding code also carries on before the work is done.',
            remediation: 'await the call, or return the promise, or attach .catch() if it is intentionally fire-and-forget.',
            fix: { del: [trimmed], add: ['await ' + trimmed] },
          }),
        );
      });
    }
    return out;
  },
};

export const untestedCentral: SecurityRule = {
  id: 'ARC-REL-004',
  slug: 'untested-central',
  title: 'Central module without tests',
  category: 'Test gap',
  languages: ['js', 'py'],
  check(ctx) {
    const out: Finding[] = [];
    const views = new Map(ctx.views.map(v => [v.file.path, v]));
    const tests = ctx.files.filter(f => f.isTest);
    const inDeg = new Map<string, number>();
    for (const e of ctx.edges) inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
    for (const n of ctx.nodes) {
      const d = inDeg.get(n.id) ?? 0;
      if (d < 3 || n.layer === 'config') continue;
      const base = n.name.replace(/\.[^.]+$/, '');
      const fnNames = n.functions.filter(f => f.exported).map(f => f.name);
      if (tests.some(t => t.text.includes(base) || fnNames.some(x => x.length > 3 && t.text.includes(x)))) continue;
      const v = views.get(n.id);
      if (!v) continue;
      const anchor = n.functions.find(x => x.exported) ?? n.functions[0];
      const ln = anchor?.lines[0] ?? 1;
      out.push(
        toFinding(untestedCentral, v, {
          line: ln,
          kind: 'potential',
          severity: d >= 6 ? 'high' : 'medium',
          confidence: 'medium',
          title: `${n.name} is used by ${d} files and no test covers it`,
          why: `A change here affects ${d} other files at once, and nothing would catch a regression.`,
          remediation: 'Add tests for the main paths and the failure cases of the exported functions.',
          note: 'Add tests for the main paths and the failure cases of the exported functions.',
        }),
      );
    }
    return out;
  },
};
