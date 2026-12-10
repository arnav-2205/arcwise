// Filtering and sorting for the Risks list. Pure, unit-tested in tests/ui.
import type { Finding, Severity } from '../lib/types';

const SEV: Record<Severity, number> = { critical: 4, high: 3, medium: 2, low: 1 };
const CONF = { high: 3, medium: 2, low: 1 } as const;

export type FindingSort = 'severity' | 'confidence' | 'category' | 'rule' | 'file';
export type KindFilter = 'all' | 'confirmed' | 'potential';

export interface FindingQuery {
  severity: Severity | 'all';
  kind: KindFilter;
  source: 'all' | 'rule' | 'llm';
  text: string;
  showDismissed: boolean;
  sort: FindingSort;
}

export const DEFAULT_FINDING_QUERY: FindingQuery = {
  severity: 'all',
  kind: 'all',
  source: 'all',
  text: '',
  showDismissed: false,
  sort: 'severity',
};

/** Text that a search over a finding looks at. */
export const findingHaystack = (f: Finding) =>
  [f.title, f.file, f.category, f.rule, f.ruleId ?? '', f.cwe ?? '', f.remediation ?? '', f.why].join(' ').toLowerCase();

export function filterFindings(
  findings: readonly Finding[],
  q: FindingQuery,
  isDismissed: (f: Finding) => boolean,
  extraText = '',
): Finding[] {
  const words = `${q.text} ${extraText}`.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const out = findings.filter(
    f =>
      (q.severity === 'all' || f.severity === q.severity) &&
      (q.kind === 'all' || f.kind === q.kind) &&
      (q.source === 'all' || f.source === q.source) &&
      (q.showDismissed || !isDismissed(f)) &&
      (!words.length || words.every(w => findingHaystack(f).includes(w))),
  );
  return sortFindings(out, q.sort);
}

export function sortFindings(list: Finding[], by: FindingSort): Finding[] {
  const sev = (x: Finding, y: Finding) => SEV[y.severity] - SEV[x.severity];
  const conf = (x: Finding, y: Finding) => CONF[y.confidence] - CONF[x.confidence];
  const id = (x: Finding, y: Finding) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
  const cmp: Record<FindingSort, (x: Finding, y: Finding) => number> = {
    severity: (x, y) => sev(x, y) || conf(x, y) || id(x, y),
    confidence: (x, y) => conf(x, y) || sev(x, y) || id(x, y),
    category: (x, y) => x.category.localeCompare(y.category) || sev(x, y) || id(x, y),
    rule: (x, y) => (x.ruleId ?? x.rule).localeCompare(y.ruleId ?? y.rule) || sev(x, y) || id(x, y),
    file: (x, y) => x.file.localeCompare(y.file) || x.lines[0] - y.lines[0] || id(x, y),
  };
  return [...list].sort(cmp[by]);
}

export const KIND_LABEL: Record<'confirmed' | 'potential', string> = { confirmed: 'Confirmed', potential: 'Potential' };

/** Link to the CWE entry when the id looks like CWE-<n>; null otherwise. */
export function cweUrl(cwe: string | undefined): string | null {
  const m = cwe?.match(/^CWE-(\d+)$/i);
  return m ? `https://cwe.mitre.org/data/definitions/${m[1]}.html` : null;
}
