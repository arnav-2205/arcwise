// ARC-SEC-002 SQL assembled from string pieces. JS/TS through the AST (template literals and `+` chains, tagged
// templates such as sql`...` are exempt); Python through the string tokens (f-strings, % formatting, .format, +).
import { staticString, ts, visit, lineOf } from '../ast';
import { perFileRule, type Hit } from './types';

const SQL_RE = /\b(?:SELECT\s[\s\S]+?\sFROM|INSERT\s+INTO|UPDATE\s+[\w."`]+\s+SET|DELETE\s+FROM)\b/;
const SQL_RE_I = new RegExp(SQL_RE.source, 'i');
const SQL_SECONDARY = /\b(?:where|values|set|join|limit|order\s+by|group\s+by|returning)\b|=|\*/i;

/** True for text that is SQL, not prose that happens to contain "select ... from". Lower-case SQL needs a second SQL cue. */
export function looksLikeSql(s: string): boolean {
  if (SQL_RE.test(s)) return true;
  return SQL_RE_I.test(s) && SQL_SECONDARY.test(s);
}

const WHY = 'A crafted value can change the query and read or modify data it should not. Use parameters so values are never parsed as SQL.';
const REMEDIATION = 'Pass values as bound parameters ($1 / ? / %s) instead of building the statement from strings.';

export const sqlConcat = perFileRule(
  {
    id: 'ARC-SEC-002',
    slug: 'sql-concat',
    title: 'SQL built from string pieces',
    category: 'Injection',
    cwe: 'CWE-89',
    languages: ['js', 'py'],
  },
  (v, emit) => {
    const mk = (line: number, tainted: boolean): Hit => ({
      line,
      // whether the interpolated pieces can be attacker-controlled depends on data flow: never 'confirmed'
      kind: 'potential',
      severity: 'high',
      confidence: tainted ? 'high' : 'medium',
      title: 'SQL built from string pieces',
      why: WHY,
      remediation: REMEDIATION,
      fix: {
        del: [v.lines[line - 1].trim()],
        add: [v.lang === 'js' ? 'db.query("... WHERE col = $1", [value])' : 'cursor.execute("... WHERE col = %s", (value,))'],
      },
    });

    if (v.lang === 'js') {
      const a = v.ast();
      if (!a) return;
      const { sf, facts, taint } = a;
      visit(sf, n => {
        if (ts.isTemplateExpression(n) && !(n.parent && ts.isTaggedTemplateExpression(n.parent))) {
          const staticText = [n.head.text, ...n.templateSpans.map(s => s.literal.text)].join(' ? ');
          if (!looksLikeSql(staticText)) return;
          const dynamic = n.templateSpans.filter(s => staticString(s.expression, facts.constStrings) === null);
          if (!dynamic.length) return;
          emit(
            mk(
              lineOf(sf, n),
              dynamic.some(s => taint.isTainted(s.expression)),
            ),
          );
        } else if (
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.PlusToken &&
          !(n.parent && ts.isBinaryExpression(n.parent) && n.parent.operatorToken.kind === ts.SyntaxKind.PlusToken)
        ) {
          const parts: ts.Expression[] = [];
          const flatten = (e: ts.Expression): void => {
            if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
              flatten(e.left);
              flatten(e.right);
            } else parts.push(e);
          };
          flatten(n);
          const literals = parts
            .filter(p => ts.isStringLiteralLike(p) || ts.isNoSubstitutionTemplateLiteral(p))
            .map(p => (p as ts.StringLiteralLike).text);
          if (!looksLikeSql(literals.join(' ? '))) return;
          const dynamic = parts.filter(p => staticString(p, facts.constStrings) === null);
          if (!dynamic.length) return;
          emit(
            mk(
              lineOf(sf, n),
              dynamic.some(p => taint.isTainted(p)),
            ),
          );
        }
      });
      return;
    }

    for (const t of v.strings) {
      if (v.code.slice(t.start, t.end).trim() === '') continue; // docstring
      const body = v.text.slice(t.bodyStart, t.bodyEnd);
      if (!looksLikeSql(body)) continue;
      const after = v.code.slice(t.end, t.end + 80);
      const before = v.code.slice(Math.max(0, t.start - 80), t.start);
      const formatted = t.interpolated && /(?<!\{)\{(?!\{)[^}]+\}/.test(body);
      const percent = /^\s*%\s*[\w([{]/.test(after) && /%[sdr(]/.test(body);
      const method = /^\s*\.format\s*\(/.test(after);
      const concat = /^\s*\+\s*(?![rbufRBUF]{0,2}["'])[\w(]/.test(after) || /[\w)\]]\s*\+\s*$/.test(before.split('\n').pop() ?? '');
      if (formatted || percent || method || concat) emit(mk(v.lineOf(t.start), false));
    }
  },
);
