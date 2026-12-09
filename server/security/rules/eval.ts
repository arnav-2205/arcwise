// ARC-SEC-004 dynamic code evaluation, ARC-SEC-005 insecure deserialization.
import { isModuleCall, staticString, ts, visit, lineOf } from '../ast';
import { isPyStringLiteral, kwarg, perFileRule, pyCalls, pyExprTainted, pyTaintedNames } from './types';

export const codeEval = perFileRule(
  {
    id: 'ARC-SEC-004',
    slug: 'dynamic-code-eval',
    title: 'Dynamic code evaluation',
    category: 'Injection',
    cwe: 'CWE-95',
    languages: ['js', 'py'],
  },
  (v, emit) => {
    const why =
      'The text is compiled and run as code. If any part of it comes from a user or a remote service, they can run their own code in this process.';
    if (v.lang === 'js') {
      const a = v.ast();
      if (!a) return;
      const { sf, facts, taint } = a;
      visit(sf, n => {
        if (!ts.isCallExpression(n) && !ts.isNewExpression(n)) return;
        const callee = ts.isIdentifier(n.expression)
          ? n.expression.text
          : ts.isPropertyAccessExpression(n.expression) && /^(window|globalThis|global|self)$/.test(n.expression.expression.getText(sf))
            ? n.expression.name.text
            : '';
        const args = n.arguments ?? [];
        const anyDynamic = args.some(x => staticString(x, facts.constStrings) === null);
        const tainted = args.some(x => taint.isTainted(x));
        if ((callee === 'eval' && ts.isCallExpression(n)) || callee === 'Function') {
          if (!args.length || !anyDynamic) return;
          emit({
            line: lineOf(sf, n),
            kind: 'potential',
            severity: 'high',
            confidence: tainted ? 'high' : 'medium',
            title:
              callee === 'eval'
                ? 'eval() of a non-constant value'
                : `${ts.isNewExpression(n) ? 'new Function' : 'Function'}() built from non-constant values`,
            why,
            remediation:
              'Parse data with JSON.parse or a purpose-built parser, and replace dynamic code with a lookup table of allowed operations.',
          });
          return;
        }
        if ((callee === 'setTimeout' || callee === 'setInterval') && args[0]) {
          const f = args[0];
          const stringy =
            ts.isStringLiteralLike(f) ||
            ts.isTemplateExpression(f) ||
            (ts.isBinaryExpression(f) && f.operatorToken.kind === ts.SyntaxKind.PlusToken);
          if (!stringy) return;
          const dynamic = staticString(f, facts.constStrings) === null;
          emit({
            line: lineOf(sf, n),
            // a string handed to a timer is evaluated as code: the construct itself is the evidence
            kind: 'confirmed',
            severity: dynamic ? 'high' : 'medium',
            confidence: 'high',
            title: `${callee}() with a string instead of a function`,
            why: 'A string argument is evaluated like eval(). Pass a function instead.',
            remediation: `Use ${callee}(() => doWork(), delay).`,
          });
          return;
        }
        if (
          ts.isCallExpression(n) &&
          isModuleCall(n, facts, ['vm'], ['runInNewContext', 'runInThisContext', 'runInContext', 'compileFunction']) &&
          anyDynamic
        ) {
          emit({
            line: lineOf(sf, n),
            kind: 'potential',
            severity: 'high',
            confidence: tainted ? 'high' : 'medium',
            title: 'vm module runs a non-constant script',
            why: 'The vm module is not a security sandbox. Code run through it can escape and reach the host process.',
            remediation: 'Do not execute user-supplied code in-process. Use a separate, locked-down process or container.',
          });
        }
      });
      return;
    }
    const tainted = pyTaintedNames(v);
    for (const c of pyCalls(v, /^(?:eval|exec)$/)) {
      const first = c.args[0];
      if (!first || isPyStringLiteral(first)) continue;
      emit({
        line: c.line,
        kind: 'potential',
        severity: 'high',
        confidence: pyExprTainted(first, tainted) ? 'high' : 'medium',
        title: `${c.name}() of a non-constant value`,
        why,
        remediation: 'Use ast.literal_eval for literals, json.loads for data, and a dispatch table for operations.',
      });
    }
  },
);

export const insecureDeserialization = perFileRule(
  {
    id: 'ARC-SEC-005',
    slug: 'insecure-deserialization',
    title: 'Deserialisation that can execute code',
    category: 'Injection',
    cwe: 'CWE-502',
    languages: ['py'],
  },
  (v, emit) => {
    const tainted = pyTaintedNames(v);
    const why =
      'Loading this format can run arbitrary code chosen by whoever wrote the data. It is only safe for data this program wrote itself and nobody else can modify.';
    for (const c of pyCalls(
      v,
      /^(?:(?:pickle|cPickle|_pickle|dill|cloudpickle|joblib)\.(?:loads?|Unpickler)|marshal\.loads?|shelve\.open|yaml\.(?:load|load_all|unsafe_load|unsafe_load_all|full_load|full_load_all))$/,
    )) {
      const first = c.args[0] ?? '';
      if (/^yaml\.(?:load|load_all)$/.test(c.name)) {
        const loader = kwarg(c.args, 'Loader') ?? c.args[1] ?? '';
        if (/Safe|BaseLoader/.test(loader)) continue;
      }
      if (isPyStringLiteral(first)) continue;
      emit({
        line: c.line,
        kind: 'potential',
        severity: 'high',
        confidence: pyExprTainted(c.args.join(','), tainted) ? 'high' : 'medium',
        title: `${c.name}() can execute code from the data it reads`,
        why,
        remediation: /^yaml/.test(c.name)
          ? 'Use yaml.safe_load.'
          : 'Use JSON (or another data-only format), or verify an HMAC over the bytes before loading.',
      });
    }
  },
);
