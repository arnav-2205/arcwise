import { describe, expect, it } from 'vitest';
import { cleanInputs } from '../../server/engine/gate/inputs';
import {
  assertionPair,
  classificationPair,
  cosineScore,
  extractionPair,
  judgePair,
  judgeStats,
  selectMetric,
  structuredPair,
  type JudgeSample,
} from '../../server/engine/gate/scoring';

const base = { taskType: 'classification' as const, hasAssertions: false, allLabelled: false, someLabelled: false, judgeAvailable: false };

describe('metric selection (audit C-5)', () => {
  it('reports unlabeled classification as agreement with the baseline, not accuracy, and says so', () => {
    const m = selectMetric(base);
    expect(m.metric).toBe('agreement');
    expect(m.description).toMatch(/not accuracy/);
    expect(m.warnings[0]).toMatch(/AGREEMENT WITH THE CURRENT VERSION, not accuracy/);
  });
  it('uses accuracy only when every input has a label', () => {
    expect(selectMetric({ ...base, allLabelled: true, someLabelled: true }).metric).toBe('accuracy');
    const partial = selectMetric({ ...base, someLabelled: true });
    expect(partial.metric).toBe('agreement');
    expect(partial.warnings.join(' ')).toMatch(/Only some inputs have labels/);
  });
  it('selects a metric per task type and assertions override', () => {
    expect(selectMetric({ ...base, taskType: 'structured' }).metric).toBe('structured-field-match');
    expect(selectMetric({ ...base, taskType: 'extraction' }).metric).toBe('extraction-f1');
    expect(selectMetric({ ...base, taskType: 'free-text', judgeAvailable: true }).metric).toBe('judge-winrate');
    const noJudge = selectMetric({ ...base, taskType: 'free-text' });
    expect(noJudge.metric).toBe('word-overlap');
    expect(noJudge.warnings[0]).toMatch(/NOT a measure of quality/);
    expect(selectMetric({ ...base, hasAssertions: true }).metric).toBe('assertion-pass-rate');
  });
});

describe('paired scores', () => {
  it('classification: agreement pairs the baseline at 100; labels score each side', () => {
    expect(classificationPair('Yes.', 'yes')).toEqual({ baseline: 100, candidate: 100 });
    expect(classificationPair('yes', 'no')).toEqual({ baseline: 100, candidate: 0 });
    expect(classificationPair('no', 'yes', 'yes')).toEqual({ baseline: 0, candidate: 100 });
  });
  it('structured: invalid baseline is excluded, invalid candidate scores zero, partial match is partial', () => {
    expect(structuredPair('not json', '{"a":1}')).toBeNull();
    expect(structuredPair('{"a":1}', 'oops')).toEqual({ baseline: 100, candidate: 0 });
    expect(structuredPair('{"a":1,"b":2}', '{"a":1,"b":3}')).toEqual({ baseline: 100, candidate: 50 });
  });
  it('extraction F1 against baseline or a label', () => {
    expect(extractionPair('a b c', 'a b c').candidate).toBe(100);
    expect(extractionPair('a b', 'a x', 'a b').candidate).toBeCloseTo(50);
    expect(extractionPair('a b', 'a x', 'a b').baseline).toBe(100);
  });
  it('assertions score each output separately', () => {
    expect(assertionPair('hello world', 'hello', [{ type: 'contains', value: 'world' }])).toEqual({ baseline: 100, candidate: 0 });
  });
  it('embedding similarity is a pure cosine helper (no provider call)', () => {
    expect(cosineScore([1, 0], [1, 0])).toBeCloseTo(100);
    expect(cosineScore([1, 0], [0, 1])).toBe(0);
    expect(cosineScore([0, 0], [1, 1])).toBe(0);
  });
});

describe('judge with swapped positions', () => {
  it('candidate winning in both orderings is a consistent win; ties are 50; disagreement is flagged', () => {
    // run1: candidate is B. run2: candidate is A.
    const win = judgePair('B', 'A');
    expect(win.row).toEqual({ baseline: 50, candidate: 100 });
    expect(win.consistent).toBe(true);
    expect(judgePair('tie', 'tie').row.candidate).toBe(50);
    const flip = judgePair('B', 'B'); // always picks B: pure position preference
    expect(flip.consistent).toBe(false);
    expect(flip.row.candidate).toBe(50);
  });
  it('reports consistency, tie rate and a position-bias warning', () => {
    const biased: JudgeSample[] = Array.from({ length: 30 }, () => judgePair('A', 'A')); // always the first position
    const s = judgeStats(biased);
    expect(s.consistencyRate).toBe(0);
    expect(s.firstPositionShare).toBe(1);
    expect(s.warnings.join(' ')).toMatch(/Position bias/);
    expect(s.warnings.join(' ')).toMatch(/agreed with itself on only 0%/);
    const clean = judgeStats(Array.from({ length: 30 }, (_, i) => (i % 2 ? judgePair('B', 'A') : judgePair('A', 'B'))));
    expect(clean.consistencyRate).toBe(1);
    expect(clean.warnings).toEqual([]);
    expect(judgeStats(Array.from({ length: 4 }, () => judgePair('tie', 'tie'))).tieRate).toBe(1);
  });
});

describe('dataset hygiene', () => {
  it('dedupes (case/space-insensitive), enforces length bounds and counts what it dropped', () => {
    const r = cleanInputs([
      { input: 'Hello  world' },
      { input: 'hello world' },
      { input: 'x' },
      { input: 'a'.repeat(9000) },
      { input: 'fine one' },
    ]);
    expect(r.inputs.map(i => i.input)).toEqual(['Hello  world', 'fine one']);
    expect(r.dropped).toEqual({ duplicate: 1, tooShort: 1, tooLong: 1 });
  });
  it('flags a low-diversity dataset of near-copies', () => {
    const copies = Array.from({ length: 40 }, (_, i) => ({
      input: `Please classify the following support ticket about billing, number ${i}`,
    }));
    const r = cleanInputs(copies);
    expect(r.lowDiversity).toBe(true);
    expect(r.warnings.join(' ')).toMatch(/Low diversity/);
    const varied = Array.from({ length: 40 }, (_, i) => ({ input: `case ${i} ${'x'.repeat(i % 7)} different opening words here ${i}` }));
    expect(cleanInputs(varied).lowDiversity).toBe(false);
  });
});
