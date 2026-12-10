// The security rule engine: runs every registered rule, then normalises the result.
//   - ids are stable (rule id + file + whitespace-normalised evidence; never the line number)
//   - findings in test files and fixtures are down-ranked one severity level, and say so
//   - findings are deduplicated and capped so a hostile repository cannot flood the report
import type { Finding, Severity } from '../../lib/types';
import { SECURITY_RULES } from './rules';
import { languageOf, makeView, type FileView, type RuleContext, type SecurityRule } from './rules/types';
import { stableId } from './stableId';

export type { RuleContext };

/** At most this many findings per rule per file. */
export const MAX_PER_RULE_PER_FILE = 10;
/** At most this many findings per rule across the repository. */
export const MAX_PER_RULE = 300;

const LOWER: Record<Severity, Severity> = { critical: 'high', high: 'medium', medium: 'low', low: 'low' };
const FIXTURE_PATH = /(^|\/)(fixtures?|__fixtures__|__mocks__|mocks?|testdata|test-data)\//i;

export const DOWNRANK_NOTE = 'Severity lowered one level because this file is a test or fixture.';

export function isTestOrFixture(path: string, isTest: boolean): boolean {
  return isTest || FIXTURE_PATH.test(path);
}

export interface EngineOptions {
  rules?: readonly SecurityRule[];
}

export function runSecurityRules(ctx: RuleContext, opts: EngineOptions = {}): Finding[] {
  const rules = opts.rules ?? SECURITY_RULES;
  const views: FileView[] = [];
  for (const f of ctx.files) {
    const lang = languageOf(f);
    if (lang) views.push(makeView(f, lang));
  }
  const sctx = { ...ctx, views };
  const testPaths = new Set(ctx.files.filter(f => isTestOrFixture(f.path, f.isTest)).map(f => f.path));

  const out: Finding[] = [];
  for (const rule of rules) {
    let raw: Finding[] = [];
    try {
      raw = rule.check(sctx);
    } catch (err) {
      // One broken rule must not hide every other finding: report the failure as a finding so it is visible.
      const file = ctx.files[0]?.path;
      if (file) {
        raw = [
          {
            id: '',
            rule: rule.slug,
            ruleId: rule.id,
            kind: 'potential',
            title: `Rule ${rule.id} failed to run`,
            severity: 'low',
            confidence: 'low',
            category: 'Engine',
            source: 'rule',
            file,
            lines: [1, 1],
            evidence: [],
            why: `The rule threw "${err instanceof Error ? err.message : String(err)}". Its results are missing from this report.`,
          },
        ];
      }
    }
    out.push(...finalize(rule, raw, testPaths));
  }
  return out.sort((a, b) => (a.file === b.file ? a.lines[0] - b.lines[0] : a.file < b.file ? -1 : 1));
}

function finalize(rule: SecurityRule, raw: Finding[], testPaths: Set<string>): Finding[] {
  const seen = new Map<string, number>();
  const perFile = new Map<string, number>();
  const kept: Finding[] = [];
  for (const f0 of raw) {
    if (kept.length >= MAX_PER_RULE) break;
    const n = (perFile.get(f0.file) ?? 0) + 1;
    perFile.set(f0.file, n);
    if (n > MAX_PER_RULE_PER_FILE) continue;
    const anchor = f0.evidence.join(' ') || `${f0.title}`;
    const base = `${rule.id}|${f0.file}|${anchor.replace(/\s+/g, ' ').trim()}`;
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    // identical evidence in the same file gets an occurrence suffix instead of colliding, so no location is lost
    const id = stableId(rule.id, f0.file, occurrence === 1 ? anchor : `${anchor}\u0000${occurrence}`);
    const f: Finding = { ...f0, id, rule: rule.slug, ruleId: rule.id, source: 'rule' };
    if (testPaths.has(f.file)) {
      f.severity = LOWER[f.severity];
      f.note = f.note ? `${f.note} ${DOWNRANK_NOTE}` : DOWNRANK_NOTE;
    }
    kept.push(f);
  }
  return kept;
}
