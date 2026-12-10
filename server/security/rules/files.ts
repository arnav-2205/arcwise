// ARC-SEC-008 unsafe file operations: request-derived paths reaching the file system without containment,
// and archive extraction without member checks. Always 'potential': a check may exist that the engine cannot see.
import { isModuleCall, ts, visit, lineOf } from '../ast';
import { perFileRule, pyCalls, pyExprTainted, pyTaintedNames } from './types';

const FS_MEMBERS = [
  'readFile',
  'readFileSync',
  'createReadStream',
  'writeFile',
  'writeFileSync',
  'appendFile',
  'appendFileSync',
  'createWriteStream',
  'unlink',
  'unlinkSync',
  'readdir',
  'readdirSync',
  'rm',
  'rmSync',
  'rename',
  'renameSync',
];
const CONTAINMENT =
  /\.startsWith\(|path\.relative\(|realpath|\.includes\(\s*['"]\.\.|isPathInside|isSubPath|secure[-_ ]?join|safeJoin|resolveSafe|sanitize-?filename|commonpath|is_relative_to|relative_to\(|secure_filename/i;

function functionText(n: ts.Node, sf: ts.SourceFile): string {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) if (ts.isFunctionLike(p)) return p.getText(sf);
  return sf.text;
}

export const unsafeFileOperation = perFileRule(
  {
    id: 'ARC-SEC-008',
    slug: 'unsafe-file-operation',
    title: 'File path or archive entry not contained',
    category: 'File access',
    cwe: 'CWE-22',
    languages: ['js', 'py'],
  },
  (v, emit) => {
    const why = 'A path such as ../../etc/passwd lets a user read, overwrite or delete files outside the folder you meant to expose.';
    if (v.lang === 'js') {
      const a = v.ast();
      if (!a) return;
      const { sf, facts, taint } = a;
      visit(sf, n => {
        if (!ts.isCallExpression(n)) return;
        const fsMember = isModuleCall(n, facts, ['fs', 'fs/promises'], FS_MEMBERS);
        const parts = n.expression.getText(sf);
        const sendFile = !fsMember && /^res(?:ponse)?\.(?:sendFile|download)$/.test(parts);
        if (/(?:^|\.)extractAllTo$/.test(parts)) {
          emit({
            line: lineOf(sf, n),
            kind: 'potential',
            severity: 'high',
            confidence: 'low',
            cwe: 'CWE-22',
            title: 'Archive extracted without checking entry paths',
            why: 'An entry named ../../x writes outside the target folder (zip-slip).',
            remediation: 'Resolve every entry path and reject any that is not inside the destination before writing.',
          });
          return;
        }
        if (!fsMember && !sendFile) return;
        const arg = n.arguments[0];
        if (!arg || !taint.isTainted(arg)) return;
        if (/basename\(/.test(arg.getText(sf))) return;
        if (
          sendFile &&
          n.arguments.slice(1).some(x => ts.isObjectLiteralExpression(x) && x.properties.some(p => p.name?.getText(sf) === 'root'))
        )
          return;
        if (CONTAINMENT.test(functionText(n, sf))) return;
        emit({
          line: lineOf(sf, n),
          kind: 'potential',
          severity: 'high',
          confidence: taint.isDirect(arg) ? 'high' : 'medium',
          title: `${fsMember ?? parts.split('.').pop()}() receives a path built from request data`,
          why,
          remediation:
            'Resolve the path against a fixed base directory and reject it unless the result still starts with that directory (or use path.basename for plain file names).',
        });
      });
      return;
    }
    const tainted = pyTaintedNames(v);
    for (const c of pyCalls(
      v,
      /^(?:open|send_file|FileResponse|os\.(?:remove|unlink|rmdir|listdir|rename)|shutil\.(?:copy|copyfile|move|rmtree))$/,
    )) {
      const first = c.args[0] ?? '';
      if (!pyExprTainted(first, tainted)) continue;
      if (/secure_filename\(|basename\(/.test(first)) continue;
      const lo = Math.max(0, c.line - 31);
      if (CONTAINMENT.test(v.codeLines.slice(lo, c.line).join('\n'))) continue;
      emit({
        line: c.line,
        kind: 'potential',
        severity: 'high',
        confidence: /\brequest\./.test(first) ? 'high' : 'medium',
        title: `${c.name}() receives a path built from request data`,
        why,
        remediation:
          'Use werkzeug.utils.secure_filename or resolve the path and check it is inside a fixed base directory (Path.resolve().is_relative_to(base)).',
      });
    }
    const tarMentioned = /\btarfile\b/.test(v.skeleton);
    for (const c of pyCalls(v, /(?:^|\.)extractall$/)) {
      const joined = c.args.join(',');
      if (/\b(?:members|filter)\s*=/.test(joined) || c.args.length > 1) continue;
      emit({
        line: c.line,
        kind: 'potential',
        severity: 'high',
        confidence: tarMentioned ? 'medium' : 'low',
        cwe: 'CWE-22',
        title: 'Archive extracted without checking member paths',
        why: 'A member named ../../x writes outside the target folder, and tar members can be links or devices.',
        remediation: "Pass filter='data' (tarfile, Python 3.12+) or validate every member's resolved path before extracting.",
      });
    }
  },
);
