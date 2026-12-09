// The worked examples in docs/EVALUATION_METHODOLOGY.md are computed here by the real code, and the test fails if
// the document does not contain the computed numbers: documentation and implementation cannot drift apart.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  binaryBounds,
  continuousBounds,
  evaluateNonInferiority,
  exactDisagreementUpperBound,
  minimumSampleSize,
  type BinaryCounts,
  type PairedScore,
} from '../../server/engine/gate/noninferiority';
import { mulberry32 } from '../../server/engine/gate/stats';

// Whitespace is normalised so Prettier's line wrapping of the Markdown cannot break a match.
const doc = readFileSync(resolve(__dirname, '../../docs/EVALUATION_METHODOLOGY.md'), 'utf8').replace(/\s+/g, ' ');
const f2 = (x: number): string => x.toFixed(2);
const expectInDoc = (s: string): void => {
  expect(doc, `document should contain "${s}"`).toContain(s);
};
const counts = (a: number, b: number, c: number, d: number): BinaryCounts => ({ n: a + b + c + d, a, b, c, d });
const samples = (k: BinaryCounts): PairedScore[] => [
  ...Array.from({ length: k.a }, () => ({ baseline: 100, candidate: 100 })),
  ...Array.from({ length: k.b }, () => ({ baseline: 100, candidate: 0 })),
  ...Array.from({ length: k.c }, () => ({ baseline: 0, candidate: 100 })),
  ...Array.from({ length: k.d }, () => ({ baseline: 0, candidate: 0 })),
];

describe('docs/EVALUATION_METHODOLOGY.md worked examples', () => {
  it('Example 1: perfect agreement is weak evidence at small n', () => {
    const expected: [number, string][] = [
      [50, '7.11'],
      [100, '3.62'],
      [200, '1.83'],
      [500, '0.74'],
    ];
    for (const [n, text] of expected) {
      expect(f2(exactDisagreementUpperBound(n) * 100)).toBe(text);
      expectInDoc(`n=${n}: ${text}`);
    }
    expect(minimumSampleSize(2)).toBe(183);
    expectInDoc('minN = 183');
    const r = evaluateNonInferiority(samples(counts(50, 0, 0, 0)), { deltaMargin: 2 });
    expect(r.decision).toBe('inconclusive');
    expectInDoc(r.reason);
  });

  it('Example 2: sparse discordant pairs use the exact bound and stay inconclusive', () => {
    const k = counts(295, 4, 1, 0);
    const bb = binaryBounds(k);
    const r = evaluateNonInferiority(samples(k), { deltaMargin: 3 });
    expect(bb.used).toBe('exact-binomial-noninferiority');
    expect(r.decision).toBe('inconclusive');
    expectInDoc(`exact lower bound ${f2(bb.exactLow)}`);
    expectInDoc(`exact upper bound ${f2(bb.exactHigh)}`);
    expectInDoc(`Newcombe lower bound ${f2(bb.newcombeLow)}`);
    expectInDoc(`mean difference ${f2(bb.diff)}`);
  });

  it('Example 3: many discordant pairs use Newcombe and can validate a wider margin', () => {
    const k = counts(350, 25, 15, 10);
    const bb = binaryBounds(k);
    const r = evaluateNonInferiority(samples(k), { deltaMargin: 6 });
    expect(bb.used).toBe('wilson-paired-noninferiority');
    expect(r.decision).toBe('validated');
    expectInDoc(`Newcombe lower bound ${f2(bb.newcombeLow)}`);
    expectInDoc(`exact lower bound ${f2(bb.exactLow)}`);
    expectInDoc(`upper bound ${f2(bb.high)}`);
    expectInDoc(`minN = ${minimumSampleSize(6)}`);
  });

  it('Example 4: a continuous score, validated at margin 5 and inconclusive at margin 3', () => {
    const rand = mulberry32(7);
    const diffs = Array.from({ length: 200 }, () => {
      const u = rand();
      return u < 0.7 ? 0 : u < 0.85 ? -(10 + rand() * 30) : 5 + rand() * 20;
    });
    const c = continuousBounds(diffs);
    const at = (delta: number) =>
      evaluateNonInferiority(
        diffs.map(d => ({ baseline: 80, candidate: 80 + d })),
        { deltaMargin: delta },
      );
    expect(c.used).toBe('paired-bootstrap-bca');
    expect(at(5).decision).toBe('validated');
    expect(at(3).decision).toBe('inconclusive');
    expectInDoc(`mean ${f2(c.mean)}`);
    expectInDoc(`BCa lower bound ${f2(c.low)}`);
    expectInDoc(`BCa upper bound ${f2(c.high)}`);
    expectInDoc(`t lower bound ${f2(c.tLow)}`);
  });

  it('Example 5: zero-variance continuous scores do not collapse', () => {
    const c = continuousBounds(new Array<number>(200).fill(0));
    expect(c.used).toBe('bounded-range-exact');
    expectInDoc(`bounded-range lower bound ${f2(c.low)}`);
  });
});
