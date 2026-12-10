// ARC-SEC-003 OS command injection. JS/TS: child_process through the AST (import/require/promisify aware).
// Python: os.system / os.popen / subprocess with a shell.
import { isModuleCall, staticString, ts, visit, lineOf } from '../ast';
import { isPyStringLiteral, kwarg, perFileRule, pyCalls, pyExprTainted, pyTaintedNames, splitArgs } from './types';

const WHY_SHELL =
  "The command is parsed by a shell. A value containing ; | $( ) or backticks runs extra commands with the server's privileges.";

function pyConstArg(expr: string): boolean {
  const e = expr.trim();
  if (isPyStringLiteral(e)) return true;
  const list = /^[[(]([\s\S]*)[\])]$/.exec(e);
  if (!list) return false;
  return splitArgs(list[1], list[1]).every(isPyStringLiteral);
}

export const commandInjection = perFileRule(
  {
    id: 'ARC-SEC-003',
    slug: 'command-injection',
    title: 'OS command built from non-constant input',
    category: 'Injection',
    cwe: 'CWE-78',
    languages: ['js', 'py'],
  },
  (v, emit) => {
    if (v.lang === 'js') {
      const a = v.ast();
      if (!a) return;
      const { sf, facts, taint } = a;
      visit(sf, n => {
        if (!ts.isCallExpression(n)) return;
        const member = isModuleCall(n, facts, ['child_process'], ['exec', 'execSync', 'spawn', 'spawnSync', 'execFile', 'execFileSync']);
        if (!member) return;
        const arg0 = n.arguments[0];
        if (!arg0) return;
        const staticCmd = staticString(arg0, facts.constStrings) !== null || /^process\.(execPath|argv0)\b/.test(arg0.getText(sf));
        const tainted = n.arguments.some(x => taint.isTainted(x));
        if (member === 'exec' || member === 'execSync') {
          if (staticCmd) return;
          emit({
            line: lineOf(sf, n),
            kind: 'potential',
            severity: 'high',
            confidence: tainted ? 'high' : 'medium',
            title: `${member}() runs a command built from non-constant values`,
            why: WHY_SHELL,
            remediation: 'Use execFile or spawn with an argument array and no shell, and validate the values against an allow-list.',
            fix: { del: [n.getText(sf).split('\n')[0].trim()], add: ["execFile('program', [arg1, arg2])"] },
          });
          return;
        }
        // spawn / execFile family: dangerous with shell enabled, or when the program itself is not a constant
        const opts = [...n.arguments].reverse().find((x): x is ts.ObjectLiteralExpression => ts.isObjectLiteralExpression(x));
        const shellProp = opts?.properties.find(
          (p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText(sf) === 'shell',
        );
        const shellOn = !!shellProp && shellProp.initializer.kind !== ts.SyntaxKind.FalseKeyword;
        const argv = n.arguments[1];
        const argvStatic =
          !argv ||
          ts.isObjectLiteralExpression(argv) ||
          (ts.isArrayLiteralExpression(argv) && argv.elements.every(e => staticString(e, facts.constStrings) !== null));
        if (shellOn) {
          if (staticCmd && argvStatic) return;
          emit({
            line: lineOf(sf, n),
            kind: 'potential',
            severity: 'high',
            confidence: tainted ? 'high' : 'medium',
            title: `${member}() with shell enabled and non-constant arguments`,
            why: WHY_SHELL,
            remediation: 'Remove `shell: true` and pass the arguments as an array.',
          });
        } else if (!staticCmd) {
          emit({
            line: lineOf(sf, n),
            kind: 'potential',
            severity: 'medium',
            confidence: tainted ? 'medium' : 'low',
            title: `${member}() runs a program chosen at run time`,
            why: 'If the program name can be influenced by a user, they choose what the server executes.',
            remediation: 'Select the program from a fixed allow-list instead of passing a variable.',
          });
        }
      });
      return;
    }

    const tainted = pyTaintedNames(v);
    for (const c of pyCalls(
      v,
      /^(?:os\.(?:system|popen)|subprocess\.(?:run|call|check_call|check_output|Popen|getoutput|getstatusoutput)|asyncio\.create_subprocess_shell)$/,
    )) {
      const positional = c.args.filter(x => !/^\w+\s*=(?!=)/.test(x));
      const first = positional[0] ?? kwarg(c.args, 'args') ?? '';
      const alwaysShell = /^(?:os\.(?:system|popen)|subprocess\.get\w+|asyncio\.create_subprocess_shell)$/.test(c.name);
      const shellKw = kwarg(c.args, 'shell');
      const shellOn = alwaysShell || (shellKw !== null && /^True\b/.test(shellKw));
      if (!shellOn || !first || pyConstArg(first)) continue;
      emit({
        line: c.line,
        endLine: c.endLine === c.line ? undefined : c.line,
        kind: 'potential',
        severity: 'high',
        confidence: pyExprTainted(first, tainted) ? 'high' : 'medium',
        title: `${c.name}() runs a shell command built from non-constant values`,
        why: WHY_SHELL,
        remediation: 'Pass a list of arguments with shell=False (the default), and validate values against an allow-list.',
        fix: { del: [v.lines[c.line - 1].trim()], add: ["subprocess.run(['program', arg1, arg2], check=True)"] },
      });
    }
  },
);
