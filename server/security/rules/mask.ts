// Lexical masker. Produces two views of a source file with the SAME length and the SAME line breaks as the original:
//   code      comments blanked (and Python docstrings), string contents kept
//   skeleton  comments blanked AND string contents blanked (quotes kept; `${}` and f-string `{}` expressions kept as code)
// Regex rules run on these views so a pattern can never fire inside a comment or a string. Offsets map 1:1 to the original.

export type MaskLang = 'js' | 'py';

export interface StringToken {
  /** Offset of the first prefix/quote character. */
  start: number;
  /** Offset just after the closing quote (or the end of the line/file for an unterminated string). */
  end: number;
  /** Offsets of the body between the quotes. */
  bodyStart: number;
  bodyEnd: number;
  quote: string;
  prefix: string;
  /** Template literal, or Python f-string. */
  interpolated: boolean;
}

export interface Masked {
  code: string;
  skeleton: string;
  strings: StringToken[];
}

const REGEX_PRECEDERS = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);
const REGEX_KEYWORDS = /(?:^|[^\w$.])(?:return|typeof|case|do|else|in|of|void|yield|await|delete|throw|new)$/;

function blankRange(arr: string[], a: number, b: number): void {
  for (let i = a; i < b && i < arr.length; i++) if (arr[i] !== '\n' && arr[i] !== '\r') arr[i] = ' ';
}

export function maskSource(text: string, lang: MaskLang): Masked {
  const code = text.split('');
  const skel = text.split('');
  const strings: StringToken[] = [];
  const n = text.length;
  return lang === 'js' ? maskJs(text, n, code, skel, strings) : maskPy(text, n, code, skel, strings);
}

function maskJs(text: string, n: number, code: string[], skel: string[], strings: StringToken[]): Masked {
  // Scans code from `start`. When `inTemplate` is true it stops at the `}` that closes a `${`.
  const scanCode = (start: number, inTemplate: boolean): number => {
    let i = start;
    let depth = 0;
    let prev = ''; // last significant character
    while (i < n) {
      const c = text[i];
      if (c === '/' && text[i + 1] === '/') {
        const e = text.indexOf('\n', i);
        const end = e < 0 ? n : e;
        blankRange(code, i, end);
        blankRange(skel, i, end);
        i = end;
        continue;
      }
      if (c === '/' && text[i + 1] === '*') {
        const e = text.indexOf('*/', i + 2);
        const end = e < 0 ? n : e + 2;
        blankRange(code, i, end);
        blankRange(skel, i, end);
        i = end;
        continue;
      }
      if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < n && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
        const closed = j < n && text[j] === c;
        const end = closed ? j + 1 : Math.min(j, n);
        strings.push({ start: i, end, bodyStart: i + 1, bodyEnd: closed ? j : end, quote: c, prefix: '', interpolated: false });
        blankRange(skel, i + 1, closed ? j : end);
        prev = c;
        i = end;
        continue;
      }
      if (c === '`') {
        i = scanTemplate(i);
        prev = '`';
        continue;
      }
      if (c === '/') {
        const before = text.slice(Math.max(0, i - 12), i).trimEnd();
        const regexOk = prev === '' || REGEX_PRECEDERS.has(prev) || REGEX_KEYWORDS.test(before);
        if (regexOk) {
          let j = i + 1;
          let inClass = false;
          while (j < n && text[j] !== '\n') {
            if (text[j] === '\\') j++;
            else if (text[j] === '[') inClass = true;
            else if (text[j] === ']') inClass = false;
            else if (text[j] === '/' && !inClass) break;
            j++;
          }
          if (j < n && text[j] === '/') {
            blankRange(skel, i + 1, j);
            i = j + 1;
            while (i < n && /[a-z]/.test(text[i])) i++;
            prev = '/';
            continue;
          }
        }
      }
      if (inTemplate) {
        if (c === '{') depth++;
        else if (c === '}') {
          if (depth === 0) return i;
          depth--;
        }
      }
      if (!/\s/.test(c)) prev = c;
      i++;
    }
    return i;
  };
  const scanTemplate = (open: number): number => {
    let i = open + 1;
    const bodyStart = i;
    while (i < n && text[i] !== '`') {
      if (text[i] === '\\') {
        blankRange(skel, i, i + 2);
        i += 2;
        continue;
      }
      if (text[i] === '$' && text[i + 1] === '{') {
        const e = scanCode(i + 2, true);
        i = e + 1;
        continue;
      }
      blankRange(skel, i, i + 1);
      i++;
    }
    const closed = i < n && text[i] === '`';
    strings.push({ start: open, end: closed ? i + 1 : n, bodyStart, bodyEnd: Math.min(i, n), quote: '`', prefix: '', interpolated: true });
    return closed ? i + 1 : n;
  };
  scanCode(0, false);
  return { code: code.join(''), skeleton: skel.join(''), strings };
}

function maskPy(text: string, n: number, code: string[], skel: string[], strings: StringToken[]): Masked {
  const isWordChar = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9_]/.test(c);
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (c === '#') {
      const e = text.indexOf('\n', i);
      const end = e < 0 ? n : e;
      blankRange(code, i, end);
      blankRange(skel, i, end);
      i = end;
      continue;
    }
    if (c !== '"' && c !== "'") {
      i++;
      continue;
    }
    let ps = i;
    while (ps > 0 && i - ps < 2 && /[rRbBuUfF]/.test(text[ps - 1])) ps--;
    if (ps < i && isWordChar(text[ps - 1])) ps = i; // the letters belong to a longer identifier
    const prefix = text.slice(ps, i);
    const triple = text.startsWith(c.repeat(3), i);
    const q = triple ? c.repeat(3) : c;
    const fstr = /[fF]/.test(prefix);
    let j = i + q.length;
    while (j < n) {
      if (text[j] === '\\') {
        j += 2;
        continue;
      }
      if (text.startsWith(q, j)) break;
      if (!triple && text[j] === '\n') break;
      j++;
    }
    const closed = j < n && text.startsWith(q, j);
    const bodyEnd = Math.min(j, n);
    const end = closed ? j + q.length : bodyEnd;
    strings.push({ start: ps, end, bodyStart: i + q.length, bodyEnd, quote: q, prefix, interpolated: fstr });
    const lineStart = text.lastIndexOf('\n', ps - 1) + 1;
    if (triple && text.slice(lineStart, ps).trim() === '') {
      // a string that starts a statement is a docstring: documentation, not code
      blankRange(code, ps, end);
      blankRange(skel, ps, end);
    } else if (fstr) {
      let k = i + q.length;
      while (k < bodyEnd) {
        if (text[k] === '{' && text[k + 1] === '{') {
          blankRange(skel, k, k + 2);
          k += 2;
        } else if (text[k] === '{') {
          let d = 1;
          k++;
          while (k < bodyEnd && d > 0) {
            if (text[k] === '{') d++;
            else if (text[k] === '}') d--;
            k++;
          }
        } else {
          blankRange(skel, k, k + 1);
          k++;
        }
      }
    } else {
      blankRange(skel, i + q.length, bodyEnd);
    }
    i = end;
  }
  return { code: code.join(''), skeleton: skel.join(''), strings };
}
