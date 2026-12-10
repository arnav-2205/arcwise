// ARC-SEC-009 cross-site scripting sinks. A sink fed only by constants is not reported; a sink fed by anything
// else is 'potential' because the value may have been sanitised where the engine cannot see.
import { staticString, ts, visit, lineOf } from '../ast';
import { isPyStringLiteral, perFileRule, pyCalls, type Hit } from './types';

const SANITISED = /sanitize|DOMPurify|purify\(|escapeHtml|escape\(|xss\(|encodeURI|he\.encode|sanitizeHtml/i;

export const xssSink = perFileRule(
  {
    id: 'ARC-SEC-009',
    slug: 'xss-sink',
    title: 'HTML sink fed by a non-constant value',
    category: 'Injection',
    cwe: 'CWE-79',
    languages: ['js', 'py'],
  },
  (v, emit) => {
    const why =
      "Text placed here is parsed as HTML. If it contains user-controlled content, a <script> or onerror= attribute runs in other users' browsers.";
    const remediation = 'Render text with textContent / normal JSX interpolation, or sanitise with DOMPurify before using an HTML sink.';
    const sink = (line: number, title: string, tainted: boolean, extra: Partial<Hit> = {}): void =>
      emit({ line, kind: 'potential', severity: 'high', confidence: tainted ? 'high' : 'medium', title, why, remediation, ...extra });

    if (v.lang === 'js') {
      const a = v.ast();
      if (a) {
        const { sf, facts, taint } = a;
        visit(sf, n => {
          const checkValue = (e: ts.Expression, title: string, at: ts.Node): void => {
            if (staticString(e, facts.constStrings) !== null) return;
            if (SANITISED.test(e.getText(sf))) return;
            sink(lineOf(sf, at), title, taint.isTainted(e));
          };
          if (
            ts.isJsxAttribute(n) &&
            n.name.getText(sf) === 'dangerouslySetInnerHTML' &&
            n.initializer &&
            ts.isJsxExpression(n.initializer) &&
            n.initializer.expression
          ) {
            const obj = n.initializer.expression;
            if (ts.isObjectLiteralExpression(obj)) {
              const html = obj.properties.find(
                (p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText(sf) === '__html',
              );
              if (html) checkValue(html.initializer, 'dangerouslySetInnerHTML with a non-constant value', n);
            } else if (!SANITISED.test(obj.getText(sf)))
              sink(lineOf(sf, n), 'dangerouslySetInnerHTML with a non-constant value', taint.isTainted(obj));
          } else if (
            ts.isBinaryExpression(n) &&
            (n.operatorToken.kind === ts.SyntaxKind.EqualsToken || n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) &&
            ts.isPropertyAccessExpression(n.left) &&
            /^(innerHTML|outerHTML)$/.test(n.left.name.text)
          ) {
            checkValue(n.right, `${n.left.name.text} assigned a non-constant value`, n);
          } else if (ts.isCallExpression(n)) {
            const callee = n.expression.getText(sf);
            if (/(?:^|\.)insertAdjacentHTML$/.test(callee) && n.arguments[1])
              checkValue(n.arguments[1], 'insertAdjacentHTML with a non-constant value', n);
            else if (/^document\.(?:write|writeln)$/.test(callee) && n.arguments[0])
              checkValue(n.arguments[0], `${callee}() with a non-constant value`, n);
          }
        });
      }
      for (const m of v.code.matchAll(/\bv-html\s*=\s*["']([^"']+)["']/g)) {
        emit({
          line: v.lineOf(m.index),
          kind: 'potential',
          severity: 'high',
          confidence: 'low',
          title: 'v-html renders its value as HTML',
          why,
          remediation: 'Use {{ }} interpolation, or sanitise the value before binding it to v-html.',
        });
      }
      return;
    }
    for (const c of pyCalls(v, /^(?:markupsafe\.)?Markup$|^(?:\w+\.)*mark_safe$/)) {
      const first = c.args[0];
      if (!first || isPyStringLiteral(first) || SANITISED.test(first)) continue;
      sink(c.line, `${c.name}() marks a non-constant value as safe HTML`, /\brequest\./.test(first));
    }
    for (const t of v.strings) {
      const body = v.text.slice(t.bodyStart, t.bodyEnd);
      const m = /\{\{[^}]*\|\s*safe\s*\}\}/.exec(body);
      if (m && v.code.slice(t.start, t.end).trim() !== '')
        sink(v.lineOf(t.bodyStart + m.index), 'Jinja |safe disables HTML escaping', false);
    }
  },
);
