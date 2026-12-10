import { createHash } from 'node:crypto';

/**
 * Stable finding id: `<rule>-<hash>`. The hash covers the rule, the file and the whitespace-normalised anchor text
 * (the evidence), never the line number, so user feedback survives edits above the finding.
 */
export function stableId(rule: string, file: string, anchor: string): string {
  const s = `${rule}|${file}|${anchor.replace(/\s+/g, ' ').trim()}`;
  return `${rule}-${createHash('sha256').update(s).digest('hex').slice(0, 12)}`;
}
