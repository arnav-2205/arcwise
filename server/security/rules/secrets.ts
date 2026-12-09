// ARC-SEC-001 hard-coded secrets. Runs on the comment-free view: a key inside a comment is not reported here
// (redaction still masks it everywhere, because redaction works on raw text).
import { findSecrets, maskSecret } from '../redact';
import { perFileRule } from './types';

export const hardcodedSecret = perFileRule(
  {
    id: 'ARC-SEC-001',
    slug: 'hardcoded-secret',
    title: 'Hard-coded credential',
    category: 'Secrets',
    cwe: 'CWE-798',
    languages: ['js', 'py'],
  },
  (v, emit) => {
    const js = v.lang === 'js';
    v.codeLines.forEach((l, i) => {
      for (const s of findSecrets(l)) {
        const masked = l.split(s.value).join(maskSecret(s.value)).trim();
        const envName = s.kind
          .toUpperCase()
          .replace(/[^A-Z]+/g, '_')
          .replace(/^_|_$/g, '');
        emit({
          line: i + 1,
          // the original line is cited; the secret is masked by toFinding
          kind: s.known ? 'confirmed' : 'potential',
          severity: s.known ? 'critical' : 'high',
          confidence: s.known ? 'high' : 'medium',
          title: `${s.kind[0].toUpperCase() + s.kind.slice(1)} written in source`,
          why: 'Anyone who can read the repository can use this credential. Keys in source also spread to forks, logs and build caches.',
          remediation: 'Rotate the credential, load it from an environment variable or a secret manager, and purge it from git history.',
          fix: { del: [masked], add: [masked.replace(/(["'])[^"']*\1/, js ? `process.env.${envName}` : `os.environ["${envName}"]`)] },
          note: 'Rotate the key. Removing it from the code does not remove it from git history.',
        });
      }
    });
    // PEM private key blocks with a real body
    for (const m of v.code.matchAll(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g)) {
      const after = v.code.slice(m.index + m[0].length, m.index + m[0].length + 400);
      const body = /^((?:[A-Za-z0-9+/=\s:,.-]|\\[nr])+)/.exec(after)?.[1] ?? '';
      if (!/[A-Za-z0-9+/=]{32,}/.test(body)) continue; // a real key has base64 lines of 64+ characters
      emit({
        line: v.lineOf(m.index),
        kind: 'confirmed',
        severity: 'critical',
        confidence: 'high',
        title: 'Private key written in source',
        why: 'A private key in the repository lets anyone who can read it impersonate the service or decrypt its traffic.',
        remediation: 'Revoke and replace the key, then load the new one from a secret manager or an untracked file.',
      });
    }
  },
);
