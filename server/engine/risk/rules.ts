// Deterministic risk rules. Every finding cites a file and a line range that exist.
// The implementation lives in server/security (rule framework, engine, redaction). This module keeps the
// historical import path working for the pipeline, explain.ts, routes and tests.
import type { Finding } from '../../../lib/types';
import { runSecurityRules, type RuleContext } from '../../security/engine';
import { findSecret, redactSecrets } from '../../security/redact';
import { stableId } from '../../security/stableId';

export { findSecret, redactSecrets, stableId };
export type { RuleContext };

/** Runs every security, LLM-safety and reliability rule. Alias of `runSecurityRules`. */
export function runRules(ctx: RuleContext): Finding[] {
  return runSecurityRules(ctx);
}

/**
 * Drops any finding whose file or lines do not exist, or whose evidence is not at those lines.
 * Evidence is compared after secret masking on both sides, so a finding whose line contains a secret still verifies.
 */
export function verifyFindings(findings: Finding[], files: Map<string, string>): { kept: Finding[]; dropped: number } {
  const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();
  const kept: Finding[] = [];
  let dropped = 0;
  for (const f of findings) {
    const text = files.get(f.file);
    if (text == null) {
      dropped++;
      continue;
    }
    const lines = text.split('\n');
    if (f.lines[0] < 1 || f.lines[1] > lines.length || f.lines[0] > f.lines[1]) {
      dropped++;
      continue;
    }
    if (f.rule !== 'hardcoded-secret' && f.evidence.length) {
      const slice = lines.slice(f.lines[0] - 1, f.lines[1]).join(' ');
      const raw = norm(slice);
      const masked = norm(redactSecrets(slice));
      if (!f.evidence.every(e => raw.includes(norm(e)) || masked.includes(norm(e)))) {
        dropped++;
        continue;
      }
    }
    kept.push(f);
  }
  return { kept, dropped };
}
