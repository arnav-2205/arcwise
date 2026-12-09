// ARC-SEC-006 predictable randomness used for secrets. Reported only when the surrounding names say the value
// is a credential, so Math.random() for UI jitter, shuffling or sampling is not flagged.
import { ts, visit, lineOf } from '../ast';
import { perFileRule, pyCalls } from './types';

const SECRET_NAME =
  /(?:token|secret|passw(?:or)?d|passwd|pwd|session[_-]?id|sessid|\bsid\b|nonce|api[_-]?key|apikey|csrf|xsrf|otp|salt|credential|auth[_-]?code|verification|reset[_-]?code|invite[_-]?code|magic[_-]?link)/i;

function nameOf(n: ts.Node | undefined, sf: ts.SourceFile): string | null {
  if (!n) return null;
  if (ts.isVariableDeclaration(n) || ts.isPropertyAssignment(n) || ts.isPropertyDeclaration(n) || ts.isBindingElement(n))
    return n.name.getText(sf);
  if (ts.isShorthandPropertyAssignment(n)) return n.name.text;
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) return n.left.getText(sf);
  return null;
}

const NOT_SECRET = /(?:count|limit|max|min|size|length|index|delay|\bms\b|timeout|ttl|expir|retry|interval)/i;

const WHY =
  'This generator is predictable: an attacker who sees a few outputs can compute the next ones. A guessable token, session id or reset code lets them take over accounts.';

export const insecureRandomness = perFileRule(
  {
    id: 'ARC-SEC-006',
    slug: 'insecure-randomness',
    title: 'Predictable randomness used for a secret',
    category: 'Cryptography',
    cwe: 'CWE-338',
    languages: ['js', 'py'],
  },
  (v, emit) => {
    if (v.lang === 'js') {
      const a = v.ast();
      if (!a) return;
      const { sf } = a;
      visit(sf, n => {
        if (!ts.isCallExpression(n) || n.expression.getText(sf) !== 'Math.random') return;
        // climb to the statement that gives the value a name; stop at statement boundaries
        let name: string | null = null;
        let fnName: string | null = null;
        for (let p: ts.Node | undefined = n.parent; p && !ts.isBlock(p) && !ts.isSourceFile(p); p = p.parent) {
          name = nameOf(p, sf);
          if (name) break;
          if (ts.isReturnStatement(p)) {
            for (let f: ts.Node | undefined = p.parent; f; f = f.parent) {
              if (ts.isFunctionLike(f)) {
                fnName = (f as ts.FunctionLikeDeclaration).name?.getText(sf) ?? nameOf(f.parent, sf);
                break;
              }
            }
            break;
          }
        }
        const label = name ?? fnName;
        if (!label || !SECRET_NAME.test(label) || NOT_SECRET.test(label)) return;
        emit({
          line: lineOf(sf, n),
          kind: 'potential',
          severity: 'medium',
          confidence: 'medium',
          title: `Math.random() used to build "${label}"`,
          why: WHY,
          remediation: "Use crypto.randomBytes(32).toString('hex') or crypto.randomUUID() (Node) / crypto.getRandomValues (browser).",
        });
      });
      return;
    }
    const hasRandom = /^\s*(?:import\s+random\b|from\s+random\s+import)/m.test(v.skeleton);
    if (!hasRandom) return;
    for (const c of pyCalls(v, /^random\.(?:random|randint|randrange|choice|choices|getrandbits|sample|randbytes)$/)) {
      const line = v.skelLines[c.line - 1];
      const assigned = /^\s*(?:self\.)?([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/.exec(line)?.[1] ?? null;
      let label = assigned;
      if (!label && /^\s*return\b/.test(line)) {
        for (let i = c.line - 2; i >= 0; i--) {
          const d = /^\s*(?:async\s+)?def\s+(\w+)/.exec(v.skelLines[i]);
          if (d) {
            label = d[1];
            break;
          }
        }
      }
      if (!label || !SECRET_NAME.test(label) || NOT_SECRET.test(label)) continue;
      emit({
        line: c.line,
        kind: 'potential',
        severity: 'medium',
        confidence: 'medium',
        title: `${c.name}() used to build "${label}"`,
        why: WHY,
        remediation: 'Use the secrets module: secrets.token_urlsafe(32), secrets.token_hex(32) or secrets.choice(...).',
      });
    }
  },
);
