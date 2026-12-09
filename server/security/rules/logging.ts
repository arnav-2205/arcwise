// ARC-SEC-010 sensitive data in logs. Reports a log call only when an identifier or property that NAMES a credential
// (password, secret, apiKey, authorization, cookie, accessToken ...) is passed to it. Text inside string literals does not count.
import { ts, visit, lineOf } from '../ast';
import { isSensitiveName } from '../redact';
import { perFileRule, pyCalls } from './types';

const JS_LOGGER =
  /^(?:this\.)?(?:console|logger|log|winston|pino|bunyan|req\.log|ctx\.log|this\.logger)\.(?:log|info|warn|error|debug|trace|fatal|verbose|silly|http)$/;
const WRAPPERS = /mask|redact|hash|sanitize|obfuscate|censor|fingerprint/i;

export const sensitiveLogging = perFileRule(
  {
    id: 'ARC-SEC-010',
    slug: 'sensitive-data-logging',
    title: 'Credential written to a log',
    category: 'Data exposure',
    cwe: 'CWE-532',
    languages: ['js', 'py'],
  },
  (v, emit) => {
    const why =
      'Logs are copied to dashboards, vendors and backups that many people can read. A credential that reaches a log is effectively published.';
    const remediation = 'Log an identifier (user id, key fingerprint) instead of the value, or pass the value through a redaction helper.';
    if (v.lang === 'js') {
      const a = v.ast();
      if (!a) return;
      const { sf } = a;
      visit(sf, n => {
        if (!ts.isCallExpression(n) || !JS_LOGGER.test(n.expression.getText(sf))) return;
        let found: string | null = null;
        let bare = false;
        for (const arg of n.arguments) {
          visit(arg, x => {
            if (found) return;
            let name: string | null = null;
            if (ts.isIdentifier(x)) {
              const p = x.parent;
              if (ts.isCallExpression(p) && p.expression === x) return; // function name, not a value
              if (ts.isPropertyAccessExpression(p) && p.name === x && ts.isCallExpression(p.parent) && p.parent.expression === p) return;
              if (ts.isPropertyAssignment(p) && p.name === x) {
                if (ts.isStringLiteralLike(p.initializer) || ts.isNumericLiteral(p.initializer)) return;
              }
              name = x.text;
            } else if (ts.isElementAccessExpression(x) && ts.isStringLiteralLike(x.argumentExpression)) name = x.argumentExpression.text;
            if (!name || !isSensitiveName(name)) return;
            // values that are not the credential itself: .length, typeof, masked through a helper, truthiness checks
            for (let p: ts.Node | undefined = x.parent; p && p !== n; p = p.parent) {
              if (ts.isTypeOfExpression(p) || (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken)) return;
              if (ts.isPropertyAccessExpression(p) && /^(length|size)$/.test(p.name.text) && p.expression !== x.parent) break;
              if (ts.isCallExpression(p) && WRAPPERS.test(p.expression.getText(sf))) return;
              if (ts.isConditionalExpression(p) && p.condition.pos <= x.pos && x.end <= p.condition.end) return;
            }
            if (ts.isPropertyAccessExpression(x.parent) && x.parent.expression === x && /^(length|size)$/.test(x.parent.name.text)) return;
            found = name;
            bare = n.arguments.some(arg => arg === x || (ts.isPropertyAccessExpression(arg) && arg.name === x));
          });
          if (found) break;
        }
        if (!found) return;
        emit({
          line: lineOf(sf, n),
          kind: 'potential',
          severity: 'medium',
          confidence: bare ? 'high' : 'medium',
          title: `"${found}" is passed to a log call`,
          why,
          remediation,
        });
      });
      return;
    }
    for (const c of pyCalls(
      v,
      /^print$|(?:^|\.)(?:logger|log|logging|LOGGER)\.(?:debug|info|warning|warn|error|exception|critical|log)$/,
    )) {
      const argText = c.argsSkel
        .join(', ')
        .replace(/\b\w*(?:mask|redact|hash|sanitize|obfuscate|censor|len|bool|type)\w*\s*\([^()]*\)/gi, ' ');
      let found: string | null = null;
      for (const m of argText.matchAll(/(?<![\w])([A-Za-z_]\w*)(?!\w|\s*\(|\s*=(?!=))/g)) {
        if (isSensitiveName(m[1])) {
          found = m[1];
          break;
        }
      }
      if (!found) continue;
      emit({
        line: c.line,
        kind: 'potential',
        severity: 'medium',
        confidence: c.argsSkel.some(x => x.trim() === found) ? 'high' : 'medium',
        title: `"${found}" is passed to a log call`,
        why,
        remediation,
      });
    }
  },
);
