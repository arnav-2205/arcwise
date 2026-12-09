// ARC-SEC-011 server-side request forgery: an outgoing request to a URL derived from the incoming request.
// Always 'potential' (an allow-list may exist elsewhere). A URL whose scheme and host are fixed constants is not reported.
import { isModuleCall, ts, visit, lineOf, type FileFacts } from '../ast';
import { perFileRule, pyCalls, pyExprTainted, pyTaintedNames } from './types';

const ALLOWLIST =
  /allow(?:ed)?[-_ ]?(?:hosts?|list|domains?|urls?|origins?)|isAllowed|ssrf|isPrivate(?:Ip|Address)|ipaddr|validate(?:Url|Host)|safeFetch|assertPublic/i;
const FIXED_HOST = /^https?:\/\/[^/?#$\s]+[/?#]/;

function fixedHost(e: ts.Expression, sf: ts.SourceFile): boolean {
  if (ts.isStringLiteralLike(e)) return FIXED_HOST.test(e.text + '/');
  if (ts.isTemplateExpression(e)) return FIXED_HOST.test(e.head.text);
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) return fixedHost(e.left, sf);
  return false;
}

function isHttpCall(call: ts.CallExpression, facts: FileFacts): boolean {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) {
    if (callee.text === 'fetch' && !facts.bindings.has('fetch')) return true;
    const b = facts.bindings.get(callee.text);
    if (
      b &&
      /^(node-fetch|undici|got|axios|ky|needle|cross-fetch)$/.test(b.module) &&
      (b.member === '*' || /^(fetch|request|get|post)$/.test(b.member))
    )
      return true;
  }
  if (
    isModuleCall(
      call,
      facts,
      ['http', 'https', 'axios', 'undici', 'got', 'ky'],
      ['get', 'request', 'post', 'put', 'delete', 'fetch', 'patch', 'head'],
    )
  )
    return true;
  return ts.isPropertyAccessExpression(callee) && /^(globalThis|window)$/.test(callee.expression.getText()) && callee.name.text === 'fetch';
}

export const ssrf = perFileRule(
  {
    id: 'ARC-SEC-011',
    slug: 'ssrf',
    title: 'Outgoing request to a URL taken from the incoming request',
    category: 'Injection',
    cwe: 'CWE-918',
    languages: ['js', 'py'],
  },
  (v, emit) => {
    const why =
      'The server will fetch whatever address a user supplies, including internal services and cloud metadata endpoints (169.254.169.254) that the user cannot reach directly.';
    const remediation =
      'Only fetch hosts from an allow-list, reject private and link-local addresses after DNS resolution, and do not follow redirects blindly.';
    if (v.lang === 'js') {
      const a = v.ast();
      if (!a) return;
      const { sf, facts, taint } = a;
      visit(sf, n => {
        if (!ts.isCallExpression(n) || !isHttpCall(n, facts)) return;
        let target: ts.Expression | undefined = n.arguments[0];
        if (target && ts.isObjectLiteralExpression(target)) {
          const prop = target.properties.find(
            (p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && /^(url|host|hostname|baseURL)$/.test(p.name.getText(sf)),
          );
          target = prop?.initializer;
        }
        if (!target || !taint.isTainted(target) || fixedHost(target, sf)) return;
        let fn: ts.Node = sf;
        for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
          if (ts.isFunctionLike(p)) {
            fn = p;
            break;
          }
        }
        if (ALLOWLIST.test(fn.getText(sf))) return;
        emit({
          line: lineOf(sf, n),
          kind: 'potential',
          severity: 'high',
          confidence: taint.isDirect(target) ? 'high' : 'medium',
          title: 'Request sent to a URL derived from request data',
          why,
          remediation,
        });
      });
      return;
    }
    const tainted = pyTaintedNames(v);
    for (const c of pyCalls(
      v,
      /^(?:requests|httpx)\.(?:get|post|put|patch|delete|head|request)$|^(?:urllib\.request\.)?urlopen$|^(?:session|client|http_client|http_session)\.(?:get|post|put|patch|delete|request)$/,
    )) {
      const target = c.args.find(x => !/^\w+\s*=(?!=)/.test(x)) ?? c.args.find(x => /^url\s*=/.test(x))?.replace(/^url\s*=\s*/, '') ?? '';
      const url = /^(?:requests|httpx)\.request$/.test(c.name) ? (c.args[1] ?? '') : target;
      if (!url || !pyExprTainted(url, tainted)) continue;
      if (/^[rRbBuUfF]{0,2}["']https?:\/\/[^/"'{]+\//.test(url)) continue;
      const lo = Math.max(0, c.line - 41);
      if (ALLOWLIST.test(v.codeLines.slice(lo, c.line).join('\n'))) continue;
      emit({
        line: c.line,
        kind: 'potential',
        severity: 'high',
        confidence: /\brequest\./.test(url) ? 'high' : 'medium',
        title: `${c.name}() called with a URL derived from request data`,
        why,
        remediation,
      });
    }
  },
);
