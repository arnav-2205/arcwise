// ARC-SEC-007 weak authentication and transport settings. Each sub-check carries its own CWE.
//   confirmed  = the configuration is visibly weak in the code itself (TLS verification off, JWT 'none', literal JWT secret ...)
//   potential  = depends on what the hashed/decoded value is (MD5 over something named password, jwt.decode)
import { isModuleCall, staticString, ts, visit, lineOf } from '../ast';
import { kwarg, perFileRule, pyCalls, type Hit } from './types';

const PASSWORDISH = /\b(?:pass(?:word|wd|phrase)?|pwd)\b|password|passwd/i;
const MIN_BCRYPT_COST = 10;

function propName(p: ts.ObjectLiteralElementLike, sf: ts.SourceFile): string | null {
  if (ts.isPropertyAssignment(p)) return p.name.getText(sf).replace(/^['"]|['"]$/g, '');
  if (ts.isShorthandPropertyAssignment(p)) return p.name.text;
  return null;
}

function isFalse(e: ts.Expression): boolean {
  return e.kind === ts.SyntaxKind.FalseKeyword;
}

function isNoneString(e: ts.Expression): boolean {
  return ts.isStringLiteralLike(e) && e.text.toLowerCase() === 'none';
}

export const weakAuthentication = perFileRule(
  {
    id: 'ARC-SEC-007',
    slug: 'weak-authentication',
    title: 'Weak authentication or transport security',
    category: 'Authentication',
    languages: ['js', 'py'],
  },
  (v, emit) => {
    const hit = (h: Omit<Hit, 'severity' | 'confidence' | 'kind'> & Partial<Pick<Hit, 'severity' | 'confidence' | 'kind'>>): void =>
      emit({ kind: 'confirmed', severity: 'high', confidence: 'high', ...h });

    if (v.lang === 'js') {
      const a = v.ast();
      if (!a) return;
      const { sf, facts } = a;
      visit(sf, n => {
        if (ts.isObjectLiteralExpression(n)) {
          const props = new Map<string, ts.Expression>();
          for (const p of n.properties) {
            const name = propName(p, sf);
            if (name && ts.isPropertyAssignment(p)) props.set(name, p.initializer);
          }
          for (const [name, val] of props) {
            const line = lineOf(sf, val);
            if (
              (name === 'algorithm' || name === 'algorithms' || name === 'alg') &&
              (isNoneString(val) || (ts.isArrayLiteralExpression(val) && val.elements.some(e => isNoneString(e))))
            ) {
              hit({
                line,
                severity: 'critical',
                cwe: 'CWE-347',
                title: "JWT algorithm 'none' accepted",
                why: 'A token with no signature is accepted, so anyone can forge a login by writing the claims themselves.',
                remediation: 'Pin an explicit signing algorithm (for example HS256 or RS256) and never include none.',
              });
            } else if (name === 'rejectUnauthorized' && isFalse(val)) {
              hit({
                line,
                cwe: 'CWE-295',
                title: 'TLS certificate verification disabled',
                why: 'The connection accepts any certificate, so an attacker on the network can impersonate the server and read or change the traffic.',
                remediation: 'Remove rejectUnauthorized: false. To trust a private CA, pass it in the `ca` option.',
              });
            } else if (name === 'ignoreExpiration' && val.kind === ts.SyntaxKind.TrueKeyword) {
              hit({
                line,
                severity: 'medium',
                cwe: 'CWE-613',
                title: 'JWT expiry is ignored',
                why: 'Stolen or old tokens keep working forever.',
                remediation: 'Remove ignoreExpiration and issue short-lived tokens with refresh.',
              });
            } else if ((name === 'secure' || name === 'httpOnly') && isFalse(val)) {
              let cookieCtx = false;
              for (let p: ts.Node | undefined = n.parent, depth = 0; p && depth < 6 && !ts.isSourceFile(p); p = p.parent, depth++) {
                if (ts.isPropertyAssignment(p) && /cookie/i.test(p.name.getText(sf))) cookieCtx = true;
                if (ts.isCallExpression(p)) {
                  if (/session|cookie/i.test(p.expression.getText(sf))) cookieCtx = true;
                  break;
                }
              }
              if (cookieCtx)
                hit({
                  line,
                  severity: 'medium',
                  confidence: 'medium',
                  cwe: name === 'secure' ? 'CWE-614' : 'CWE-1004',
                  title: `Session cookie with ${name}: false`,
                  why:
                    name === 'secure'
                      ? 'The cookie is also sent over plain HTTP, where it can be read by anyone on the network.'
                      : 'Scripts running on the page, including injected ones, can read the cookie.',
                  remediation: `Set ${name}: true (use secure only behind HTTPS and set trust proxy correctly).`,
                });
            }
          }
          const origin = props.get('origin');
          const cred = props.get('credentials');
          if (origin && ts.isStringLiteralLike(origin) && origin.text === '*' && cred && cred.kind === ts.SyntaxKind.TrueKeyword) {
            hit({
              line: lineOf(sf, origin),
              cwe: 'CWE-942',
              severity: 'medium',
              title: 'CORS allows every origin together with credentials',
              why: 'Any website can then make authenticated requests as the logged-in user if the server reflects the origin or the browser rule is bypassed.',
              remediation: 'List the exact trusted origins instead of "*" when credentials are allowed.',
            });
          }
        }
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          if (/NODE_TLS_REJECT_UNAUTHORIZED$/.test(n.left.getText(sf)) && /^['"]?0['"]?$/.test(n.right.getText(sf))) {
            hit({
              line: lineOf(sf, n),
              cwe: 'CWE-295',
              title: 'TLS certificate verification disabled for the whole process',
              why: 'Every HTTPS request made by this process accepts any certificate.',
              remediation: 'Remove NODE_TLS_REJECT_UNAUTHORIZED=0 and fix the certificate chain instead.',
            });
          }
        }
        if (!ts.isCallExpression(n)) return;
        const jwtMember = isModuleCall(n, facts, ['jsonwebtoken'], ['sign', 'verify', 'decode']);
        if (jwtMember === 'sign' || jwtMember === 'verify') {
          const secret = n.arguments[1];
          const lit = secret ? staticString(secret, facts.constStrings) : null;
          if (lit !== null && lit.length > 0) {
            hit({
              line: lineOf(sf, n),
              cwe: 'CWE-798',
              title: `jwt.${jwtMember}() uses a hard-coded secret`,
              why: 'Anyone who can read the code can forge valid tokens for any user.',
              remediation: 'Load the signing secret from configuration and use a long random value.',
            });
          }
        } else if (jwtMember === 'decode') {
          hit({
            line: lineOf(sf, n),
            kind: 'potential',
            severity: 'medium',
            confidence: 'low',
            cwe: 'CWE-347',
            title: 'jwt.decode() does not verify the signature',
            why: 'If the decoded claims are used for authorisation, a forged token is accepted.',
            remediation: 'Use jwt.verify(token, secret, { algorithms: [...] }) for anything that makes a security decision.',
          });
        }
        const bc = isModuleCall(n, facts, ['bcrypt', 'bcryptjs'], ['hash', 'hashSync', 'genSalt', 'genSaltSync']);
        if (bc) {
          const arg = bc.startsWith('genSalt') ? n.arguments[0] : n.arguments[1];
          if (arg && ts.isNumericLiteral(arg) && Number(arg.text) < MIN_BCRYPT_COST) {
            hit({
              line: lineOf(sf, n),
              severity: 'medium',
              cwe: 'CWE-916',
              title: `bcrypt cost factor ${arg.text} is too low`,
              why: 'A low cost makes stolen password hashes cheap to crack with a GPU.',
              remediation: `Use a cost of at least ${MIN_BCRYPT_COST} (12 is a common choice) and re-hash on login.`,
            });
          }
        }
        const hashFn = isModuleCall(n, facts, ['crypto'], ['createHash']);
        if (hashFn && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0]) && /^(md5|sha1)$/i.test(n.arguments[0].text)) {
          const upd = n.parent && ts.isPropertyAccessExpression(n.parent) && n.parent.name.text === 'update' ? n.parent.parent : null;
          if (upd && ts.isCallExpression(upd) && upd.arguments[0] && PASSWORDISH.test(upd.arguments[0].getText(sf))) {
            hit({
              line: lineOf(sf, n),
              kind: 'potential',
              confidence: 'medium',
              cwe: 'CWE-328',
              title: `${n.arguments[0].text.toUpperCase()} used on something named like a password`,
              why: 'MD5 and SHA-1 are fast to brute-force. Password hashes must be slow and salted.',
              remediation: 'Use bcrypt, scrypt or argon2.',
            });
          }
        }
      });
      return;
    }

    // ---- Python ----
    for (const c of pyCalls(v, /^jwt\.(?:encode|decode)$/)) {
      const joined = c.args.join(', ');
      const algKw = kwarg(c.args, 'algorithms') ?? kwarg(c.args, 'algorithm') ?? '';
      if (/['"]none['"]/i.test(algKw)) {
        hit({
          line: c.line,
          severity: 'critical',
          cwe: 'CWE-347',
          title: "JWT algorithm 'none' accepted",
          why: 'A token with no signature is accepted, so anyone can forge a login.',
          remediation: 'Pin an explicit signing algorithm such as HS256 or RS256.',
        });
      }
      if (/verify_signature['"]?\s*:\s*False/.test(joined) || /\bverify\s*=\s*False\b/.test(joined)) {
        hit({
          line: c.line,
          severity: 'critical',
          cwe: 'CWE-347',
          title: 'JWT signature verification disabled',
          why: 'Any forged token is accepted as genuine.',
          remediation: 'Remove verify=False / verify_signature: False.',
        });
      }
      const secret = c.args[1];
      if (secret && !/^\w+\s*=(?!=)/.test(secret) && /^(?:[rRbBuU]{0,2})(?:"[^"\n]+"|'[^'\n]+')$/.test(secret)) {
        hit({
          line: c.line,
          cwe: 'CWE-798',
          title: `jwt.${c.name.split('.')[1]}() uses a hard-coded secret`,
          why: 'Anyone who can read the code can forge valid tokens for any user.',
          remediation: 'Load the signing secret from configuration.',
        });
      }
    }
    for (const c of pyCalls(v, /^hashlib\.(?:md5|sha1|new)$/)) {
      const algo = c.name === 'hashlib.new' ? /^['"](md5|sha1)['"]/i.exec(c.args[0] ?? '')?.[1] : c.name.split('.')[1];
      if (!algo || !/^(md5|sha1)$/i.test(algo)) continue;
      if (PASSWORDISH.test(c.args.join(' ')) || PASSWORDISH.test(v.lines[c.line - 1] ?? '')) {
        hit({
          line: c.line,
          kind: 'potential',
          confidence: 'medium',
          cwe: 'CWE-328',
          title: `${algo.toUpperCase()} used on something named like a password`,
          why: 'MD5 and SHA-1 are fast to brute-force. Password hashes must be slow and salted.',
          remediation: 'Use bcrypt, scrypt, argon2 or hashlib.scrypt.',
        });
      }
    }
    for (const c of pyCalls(v, /^bcrypt\.gensalt$/)) {
      const r = Number(/^(?:rounds\s*=\s*)?(\d+)$/.exec(c.args[0] ?? '')?.[1] ?? NaN);
      if (r < MIN_BCRYPT_COST)
        hit({
          line: c.line,
          severity: 'medium',
          cwe: 'CWE-916',
          title: `bcrypt cost factor ${r} is too low`,
          why: 'A low cost makes stolen password hashes cheap to crack.',
          remediation: `Use at least ${MIN_BCRYPT_COST} rounds (12 is a common choice).`,
        });
    }
    for (const c of pyCalls(v, /(?:^|\.)set_cookie$/)) {
      for (const [kw, cwe] of [
        ['secure', 'CWE-614'],
        ['httponly', 'CWE-1004'],
      ] as const) {
        if (/^False\b/.test(kwarg(c.args, kw) ?? ''))
          hit({
            line: c.line,
            severity: 'medium',
            confidence: 'medium',
            cwe,
            title: `Cookie set with ${kw}=False`,
            why: 'The cookie is exposed to network sniffing or to scripts on the page.',
            remediation: `Set ${kw}=True.`,
          });
      }
    }
    for (const m of v.skeleton.matchAll(/^[ \t]*((?:SESSION|CSRF)_COOKIE_(?:SECURE|HTTPONLY))\s*=\s*False\b/gm)) {
      hit({
        line: v.lineOf(m.index),
        severity: 'medium',
        confidence: 'medium',
        cwe: /SECURE/.test(m[1]) ? 'CWE-614' : 'CWE-1004',
        title: `${m[1]} = False`,
        why: 'The session cookie is exposed to network sniffing or to scripts on the page.',
        remediation: `Set ${m[1]} = True.`,
      });
    }
    for (const c of pyCalls(v, /^(?:\w+\.)?(?:add_middleware|CORS|CORSMiddleware)$/)) {
      const joined = c.args.join(', ');
      if (
        /(?:allow_origins|origins)\s*=\s*(?:\[[^\]]*['"]\*['"][^\]]*\]|['"]\*['"])/.test(joined) &&
        /(?:allow_credentials|supports_credentials)\s*=\s*True/.test(joined)
      ) {
        hit({
          line: c.line,
          severity: 'medium',
          cwe: 'CWE-942',
          title: 'CORS allows every origin together with credentials',
          why: 'Any website can make authenticated requests on behalf of a logged-in user.',
          remediation: 'List the exact trusted origins when credentials are allowed.',
        });
      }
    }
    // TLS verification off: verify=False inside a non-jwt call, unverified contexts, CERT_NONE, check_hostname = False
    for (const m of v.skeleton.matchAll(/\bverify\s*=\s*False\b/g)) {
      const callee = enclosingCallName(v.skeleton, m.index);
      if (callee && /^jwt\./.test(callee)) continue;
      hit({
        line: v.lineOf(m.index),
        cwe: 'CWE-295',
        title: 'TLS certificate verification disabled',
        why: 'The connection accepts any certificate, so a network attacker can impersonate the server.',
        remediation: 'Remove verify=False. To trust a private CA, pass verify="/path/to/ca.pem".',
      });
    }
    for (const m of v.skeleton.matchAll(/\bssl\._create_unverified_context\b|\bssl\.CERT_NONE\b|\bcheck_hostname\s*=\s*False\b/g)) {
      hit({
        line: v.lineOf(m.index),
        cwe: 'CWE-295',
        title: 'TLS certificate verification disabled',
        why: 'The connection accepts any certificate, so a network attacker can impersonate the server.',
        remediation: 'Use ssl.create_default_context() and keep verification enabled.',
      });
    }
  },
);

/** Dotted name of the innermost call whose parentheses enclose `index` in skeleton text, or null. */
function enclosingCallName(skel: string, index: number): string | null {
  let depth = 0;
  for (let i = index - 1; i >= 0 && index - i < 4000; i--) {
    const c = skel[i];
    if (c === ')' || c === ']' || c === '}') depth++;
    else if (c === '(' || c === '[' || c === '{') {
      if (depth === 0) {
        if (c !== '(') return null;
        return /([A-Za-z_][\w.]*)\s*$/.exec(skel.slice(Math.max(0, i - 80), i))?.[1] ?? null;
      }
      depth--;
    }
  }
  return null;
}
