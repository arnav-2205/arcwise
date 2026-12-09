// Walks fixtures/security/<rule-slug>/{positive,negative}. Adding a case means adding a file (and, for a positive
// case, an entry in expected.json). Every positive file must yield exactly the expected findings of that rule;
// every negative file must yield none from that rule.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SECURITY_RULES } from '../../../server/security/rules';
import { scan } from './helpers';

interface Expected {
  ruleId: string;
  slug: string;
  positive: Record<string, { line: number; kind: string; severity: string }[]>;
  negative: string[];
}

const ROOT = path.resolve('fixtures', 'security');
const slugs = readdirSync(ROOT, { withFileTypes: true })
  .filter(d => d.isDirectory() && existsSync(path.join(ROOT, d.name, 'expected.json')))
  .map(d => d.name);

function load(slug: string): { expected: Expected; files: { path: string; text: string }[] } {
  const dir = path.join(ROOT, slug);
  const expected = JSON.parse(readFileSync(path.join(dir, 'expected.json'), 'utf8')) as Expected;
  const files: { path: string; text: string }[] = [];
  for (const kind of ['positive', 'negative']) {
    const d = path.join(dir, kind);
    if (!existsSync(d)) continue;
    for (const name of readdirSync(d)) files.push({ path: `${kind}/${name}`, text: readFileSync(path.join(d, name), 'utf8') });
  }
  return { expected, files };
}

describe('fixture coverage', () => {
  it('has fixtures for every file-level rule and at least 2 positive and 2 negative cases each', () => {
    const covered = new Set<string>();
    for (const slug of slugs) {
      const { expected } = load(slug);
      covered.add(expected.ruleId);
      expect(Object.keys(expected.positive).length, `${slug} positive`).toBeGreaterThanOrEqual(2);
      expect(expected.negative.length, `${slug} negative`).toBeGreaterThanOrEqual(2);
    }
    // ARC-LLM-xxx and ARC-REL-004 need detected LLM call sites / a dependency graph; they are covered by tests/fixtures.test.ts
    const needsGraph = new Set(['ARC-LLM-001', 'ARC-LLM-002', 'ARC-LLM-003', 'ARC-REL-004']);
    const missing = SECURITY_RULES.filter(r => !covered.has(r.id) && !needsGraph.has(r.id)).map(r => r.id);
    expect(missing).toEqual([]);
  });

  it('every expected.json names a registered rule with the matching slug', () => {
    for (const slug of slugs) {
      const { expected } = load(slug);
      const rule = SECURITY_RULES.find(r => r.id === expected.ruleId);
      expect(rule?.slug, slug).toBe(expected.slug);
      expect(slug).toBe(expected.slug);
    }
  });
});

for (const slug of slugs) {
  describe(`rule fixtures: ${slug}`, () => {
    const { expected, files } = load(slug);
    const findings = scan(files).filter(f => f.ruleId === expected.ruleId);

    for (const [name, hits] of Object.entries(expected.positive)) {
      it(`reports ${name}`, () => {
        const got = findings
          .filter(f => f.file === `positive/${name}`)
          .map(f => ({ line: f.lines[0], kind: f.kind, severity: f.severity }));
        expect(got).toEqual(hits);
      });
    }
    for (const name of expected.negative) {
      it(`stays silent on ${name}`, () => {
        expect(findings.filter(f => f.file === `negative/${name}`).map(f => `${f.lines[0]}: ${f.title}`)).toEqual([]);
      });
    }
    it('every finding in the fixture set is accounted for', () => {
      const listed = new Set(Object.keys(expected.positive).map(n => `positive/${n}`));
      for (const f of findings) expect(listed.has(f.file), `${f.file}:${f.lines[0]} ${f.title}`).toBe(true);
    });
  });
}
