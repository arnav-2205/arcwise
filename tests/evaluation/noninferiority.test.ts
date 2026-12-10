import { describe, expect, it } from 'vitest';
import {
  averageRepeats,
  binaryBounds,
  clopperPearsonUpper,
  continuousBounds,
  evaluateNonInferiority,
  exactDisagreementUpperBound,
  exactLowerBound,
  minimumSampleSize,
  newcombeBounds,
  normalQuantile,
  tQuantile,
  type BinaryCounts,
  type PairedScore,
} from '../../server/engine/gate/noninferiority';
import { mulberry32 } from '../../server/engine/gate/stats';

function binarySamples(k: BinaryCounts): PairedScore[] {
  const s: PairedScore[] = [];
  const add = (n: number, baseline: number, candidate: number): void => {
    for (let i = 0; i < n; i++) s.push({ baseline, candidate });
  };
  add(k.a, 100, 100);
  add(k.b, 100, 0);
  add(k.c, 0, 100);
  add(k.d, 0, 0);
  return s;
}
const counts = (a: number, b: number, c: number, d: number): BinaryCounts => ({ n: a + b + c + d, a, b, c, d });

describe('special functions', () => {
  it('normal and t quantiles match textbook values', () => {
    expect(normalQuantile(0.975)).toBeCloseTo(1.959964, 4);
    expect(normalQuantile(0.95)).toBeCloseTo(1.644854, 4);
    expect(tQuantile(0.975, 10)).toBeCloseTo(2.228139, 4);
    expect(tQuantile(0.975, 2)).toBeCloseTo(4.302653, 4);
  });
  it('Clopper-Pearson upper bound solves P(X<=x; U) = alpha (independent check)', () => {
    const u = clopperPearsonUpper(3, 100, 0.025);
    let cdf = 0;
    let c = 1; // C(100, i)
    for (let i = 0; i <= 3; i++) {
      cdf += c * Math.pow(u, i) * Math.pow(1 - u, 100 - i);
      c = (c * (100 - i)) / (i + 1);
    }
    expect(cdf).toBeCloseTo(0.025, 6);
    expect(u).toBeCloseTo(0.0852, 3); // published 95% two-sided CP upper bound for 3/100
  });
});

describe('exact bound with zero discordant pairs (audit C-1)', () => {
  it.each([
    [50, 7.11],
    [100, 3.62],
    [200, 1.83],
    [500, 0.74],
  ])('n=%i perfect agreement: the true disagreement rate could still be %f points', (n, expected) => {
    expect(exactDisagreementUpperBound(n) * 100).toBeCloseTo(expected, 2);
    expect(exactLowerBound(counts(n, 0, 0, 0)) * 100).toBeCloseTo(-expected, 2);
  });
  it('minimum n follows ln(alpha)/ln(1-delta/100)', () => {
    // Exact arithmetic: ln(0.025)/ln(0.98) = 182.6, so 183 (not 184) is the smallest n that works.
    expect(minimumSampleSize(2)).toBe(183);
    expect(exactDisagreementUpperBound(183) * 100).toBeLessThan(2);
    expect(exactDisagreementUpperBound(182) * 100).toBeGreaterThan(2);
    expect(minimumSampleSize(1)).toBe(368);
    expect(minimumSampleSize(5)).toBe(72);
    expect(() => minimumSampleSize(0)).toThrow();
  });
});

describe('decision matrix', () => {
  const run = (k: BinaryCounts, delta = 2, extra: { nSubmitted?: number } = {}) =>
    evaluateNonInferiority(binarySamples(k), { deltaMargin: delta, ...extra });

  it('REGRESSION: 50 perfect agreements is inconclusive, never validated', () => {
    const r = run(counts(50, 0, 0, 0));
    expect(r.decision).toBe('inconclusive');
    expect(r.reason).toMatch(/n=50 is below the minimum 183 needed to demonstrate a 2-point margin/);
    expect(r.ciLow).toBeCloseTo(-7.11, 2);
  });
  it('validates once n reaches minN with zero discordant pairs, not one sample earlier', () => {
    expect(run(counts(183, 0, 0, 0)).decision).toBe('validated');
    expect(run(counts(182, 0, 0, 0)).decision).toBe('inconclusive');
  });
  it('is inconclusive (not equivalent) when the interval straddles the margin', () => {
    const r = run(counts(295, 4, 1, 0), 3);
    expect(r.decision).toBe('inconclusive');
    expect(r.ciLow).toBeLessThan(-3);
    expect(r.ciHigh).toBeGreaterThan(-3);
    expect(r.reason).toMatch(/not above the -3 point margin/);
  });
  it('fails when the upper bound is below -delta', () => {
    const r = run(counts(270, 30, 0, 0));
    expect(r.decision).toBe('failed');
    expect(r.ciHigh).toBeLessThan(-2);
    expect(r.reason).toMatch(/demonstrably worse/);
  });
  it('refuses to validate when too many replays failed, even with a good interval', () => {
    const r = run(counts(300, 0, 0, 0), 2, { nSubmitted: 400 });
    expect(r.decision).toBe('inconclusive');
    expect(r.errorRate).toBeCloseTo(0.25);
    expect(r.reason).toMatch(/100 of 400 inputs.*failed or timed out/);
  });
  it('returns inconclusive with no usable samples', () => {
    expect(evaluateNonInferiority([], { deltaMargin: 2 }).decision).toBe('inconclusive');
  });
  it('a better candidate is validated and the mean difference is positive', () => {
    const r = run(counts(300, 0, 20, 0), 2);
    expect(r.decision).toBe('validated');
    expect(r.meanDiff).toBeCloseTo((20 / 320) * 100, 6);
  });
});

describe('discordant pairs: hand-computed bounds', () => {
  it('b=3, c=0, n=100 (baseline right and candidate wrong 3 times)', () => {
    // D >= -CP_upper(3; 100, 0.025) = -8.52 points
    const k = counts(97, 3, 0, 0);
    expect(exactLowerBound(k) * 100).toBeCloseTo(-8.52, 1);
    const r = evaluateNonInferiority(binarySamples(k), { deltaMargin: 2 });
    expect(r.method).toBe('exact-binomial-noninferiority');
    expect(r.meanDiff).toBeCloseTo(-3, 6);
  });
  it('conditional bound for c>0 follows its formula', () => {
    // n=200, b=3, c=1: m=4, pi_L = CP_lower(1;4,0.0125) ; psi_U = CP_upper(4;200,0.0125); D_L = -psi_U (1-2 pi_L)
    const k = counts(196, 3, 1, 0);
    const piL = 1 - Math.pow(1 - 0.0125, 1 / 4); // CP lower bound for 1 of 4 solves 1-(1-p)^4 = alpha/2
    const psiU = clopperPearsonUpper(4, 200, 0.0125);
    expect(exactLowerBound(k)).toBeCloseTo(-psiU * (1 - 2 * piL), 6);
    expect(exactLowerBound(k)).toBeCloseTo(-0.055, 3);
  });
  it('exact upper bound mirrors the lower bound', () => {
    const k = counts(196, 3, 1, 0);
    const swapped = counts(196, 1, 3, 0);
    // upper(k) = -lower(swapped)
    expect(-exactLowerBound(swapped)).toBeGreaterThan(0);
    const bb = binaryBounds(k);
    expect(bb.exactHigh).toBeCloseTo(-exactLowerBound(swapped) * 100, 9);
  });
});

describe('Newcombe vs exact', () => {
  it('agree within tolerance when there are enough discordant pairs, with exact the more conservative', () => {
    let worst = 0;
    for (const n of [200, 400, 800]) {
      for (const b of [10, 20, 30]) {
        for (const c of [10, 20, 30]) {
          const k = counts(n - b - c, b, c, 0);
          const bb = binaryBounds(k);
          expect(bb.used).toBe('wilson-paired-noninferiority');
          worst = Math.max(worst, Math.abs(bb.newcombeLow - bb.exactLow));
          expect(bb.exactLow).toBeLessThanOrEqual(bb.newcombeLow + 0.25);
        }
      }
    }
    expect(worst).toBeLessThan(5);
  });
  it('uses the exact bound when discordant pairs are sparse', () => {
    expect(binaryBounds(counts(95, 3, 2, 0)).used).toBe('exact-binomial-noninferiority');
  });
  it('Newcombe symmetric case: equal discordant counts give a bound symmetric around 0', () => {
    const [lo, hi] = newcombeBounds(counts(360, 20, 20, 0));
    expect(lo).toBeCloseTo(-hi, 9);
  });
});

describe('seeded Monte-Carlo coverage', () => {
  // True degradation equal to the margin (2 points) is the least favourable null: the false-validation rate must be <= alpha.
  const simulate = (n: number, thetaB: number, thetaC: number, runs: number, seed: number): number => {
    const rand = mulberry32(seed);
    let validated = 0;
    for (let r = 0; r < runs; r++) {
      let b = 0;
      let c = 0;
      for (let i = 0; i < n; i++) {
        const u = rand();
        if (u < thetaB) b++;
        else if (u < thetaB + thetaC) c++;
      }
      const bb = binaryBounds(counts(n - b - c, b, c, 0));
      if (bb.low > -2) validated++;
    }
    return validated / runs;
  };
  it.each([
    ['sparse discordance (exact path)', 0.02, 0.0],
    ['moderate discordance', 0.06, 0.04],
    ['heavy discordance (Newcombe path)', 0.12, 0.1],
  ])('false-validation rate at true D = -delta stays near or below alpha: %s', (_name, thetaB, thetaC) => {
    const rate = simulate(300, thetaB, thetaC, 2000, 12345);
    expect(rate).toBeLessThanOrEqual(0.025 + 0.012);
  });
  it('has non-trivial power but is conservative: a truly identical candidate (about 4 discordant pairs of 400) validates in a minority of runs', () => {
    // Documented limitation: the conservative exact bound costs power when a few discordant pairs exist (measured 0.37).
    const rate = simulate(400, 0.005, 0.005, 500, 99);
    expect(rate).toBeGreaterThan(0.2);
    expect(rate).toBeLessThan(0.7);
  });
});

describe('continuous scores', () => {
  const mix = (n: number, seed: number): number[] => {
    const rand = mulberry32(seed);
    return Array.from({ length: n }, () => {
      const u = rand();
      return u < 0.7 ? 0 : u < 0.85 ? -(10 + rand() * 30) : 5 + rand() * 20;
    });
  };
  it('is reproducible: same seed gives the same interval; a different seed differs slightly', () => {
    const d = mix(200, 7);
    const a = continuousBounds(d, 0.025, 42);
    const b = continuousBounds(d, 0.025, 42);
    expect(a).toEqual(b);
    expect(continuousBounds(d, 0.025, 43).low).not.toBe(a.low);
  });
  it('uses BCa for a normal-size sample and reports the t bound for comparison', () => {
    const a = continuousBounds(mix(200, 7));
    expect(a.used).toBe('paired-bootstrap-bca');
    expect(a.tLow).toBeLessThan(a.mean);
    expect(Math.abs(a.low - a.tLow)).toBeLessThan(1);
  });
  it('zero variance does NOT collapse to a point: it falls back to the bounded-range exact bound', () => {
    const c = continuousBounds(new Array<number>(100).fill(0));
    expect(c.used).toBe('bounded-range-exact');
    expect(c.low).toBeCloseTo(-100 * exactDisagreementUpperBound(100), 9);
    expect(c.note).toMatch(/zero variance/);
  });
  it('tiny n uses the t bound', () => {
    const c = continuousBounds([0, -1, 0, -2, 0, -1, 0, 0, -1, 0]);
    expect(c.used).toBe('t-paired-noninferiority');
    const expected = c.mean - (tQuantile(0.975, 9) * c.sd) / Math.sqrt(10);
    expect(c.low).toBeCloseTo(expected, 9);
  });
  it('decision: a clearly degraded continuous score fails; a good one needs minN', () => {
    const failing = evaluateNonInferiority(
      Array.from({ length: 200 }, (_, i) => ({ baseline: 90, candidate: 70 + (i % 5) })),
      { deltaMargin: 2 },
    );
    expect(failing.decision).toBe('failed');
    const small = evaluateNonInferiority(
      Array.from({ length: 40 }, (_, i) => ({ baseline: 80, candidate: 80 + (i % 3) - 1 })),
      { deltaMargin: 2 },
    );
    expect(small.decision).toBe('inconclusive');
    expect(small.reason).toMatch(/below the minimum 183/);
  });
  it('averages repeats per input before analysis and ignores failed repeats', () => {
    expect(
      averageRepeats([
        [100, 0],
        [100, null],
        [null, null],
      ]),
    ).toEqual([50, 100, null]);
  });
});
