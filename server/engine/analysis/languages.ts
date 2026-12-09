import type { SourceLanguage } from '../../contracts/analysis';

const TS_EXT = new Set(['.ts', '.tsx', '.mts', '.cts']);
const JS_EXT = new Set(['.js', '.jsx', '.mjs', '.cjs']);

export function extOf(p: string): string {
  const base = p.slice(p.lastIndexOf('/') + 1);
  const i = base.lastIndexOf('.');
  return i <= 0 ? '' : base.slice(i).toLowerCase();
}

export function languageOf(p: string): SourceLanguage {
  const e = extOf(p);
  if (TS_EXT.has(e)) return 'typescript';
  if (JS_EXT.has(e)) return 'javascript';
  if (e === '.py') return 'python';
  return 'unsupported';
}

/** NUL bytes in the first 8 KiB are the classic binary-file signal. */
export function looksBinary(text: string): boolean {
  const n = Math.min(text.length, 8192);
  for (let i = 0; i < n; i++) if (text.charCodeAt(i) === 0) return true;
  return false;
}

/** Number of lines; a trailing newline does not add a line and an empty file has none. */
export function countLines(text: string): number {
  if (text.length === 0) return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return text.charCodeAt(text.length - 1) === 10 ? n - 1 : n;
}

/** Config files consumed by the resolver instead of being analysed as code. */
export function isConfigFile(p: string): boolean {
  const base = p.slice(p.lastIndexOf('/') + 1);
  return /^(tsconfig(\..+)?|jsconfig(\..+)?)\.json$/.test(base) || base === 'package.json' || base === 'pnpm-workspace.yaml';
}
