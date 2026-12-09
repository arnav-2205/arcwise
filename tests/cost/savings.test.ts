import { describe, expect, it } from 'vitest';
import { headlineSavings, siteQuality, type ValidatedSaving } from '../../lib/savings';
import type { LedgerEntry, Recommendation } from '../../lib/types';
import { makeSite } from './helpers';

const rec = (id: string, siteId: string, low: number, high: number, status: Recommendation['status'] = 'unvalidated'): Recommendation => ({
  id,
  siteId,
  kind: 'model-fit',
  title: '',
  detail: '',
  saving: { low, high },
  qualityRisk: 'low',
  status,
  change: { del: [], add: [] },
  replayable: true,
});
const ledger = (siteId: string, monthlySaving: number): LedgerEntry => ({
  id: `l-${siteId}`,
  recId: 'r',
  siteId,
  title: '',
  monthlySaving,
  validationId: 'v',
  createdAt: '',
});
const exp = (siteId: string, perCall: number, calls: number, src: ValidatedSaving['callsSource'] = 'default'): ValidatedSaving => ({
  siteId,
  recId: `R-${siteId}`,
  perCallSavingUsd: perCall,
  callsPerMonth: calls,
  callsSource: src,
});

describe('headline: estimates never double count', () => {
  it('takes the best recommendation per call site and reports a low/high/mid range', () => {
    const h = headlineSavings([rec('1', 'a', 10, 20), rec('2', 'a', 40, 60), rec('3', 'b', 5, 5), rec('4', 'c', 100, 100, 'atrisk')], []);
    expect(h.unvalidated).toBe(55);
    expect(h.estimatedUnvalidated).toEqual({ low: 45, high: 65, mid: 55, siteCount: 2, provenance: 'estimated' });
    expect(h.validated.monthlyUsd).toBe(0);
  });

  it('keeps inconclusive estimates but drops failed ones and recommendations with no estimate', () => {
    const none: Recommendation = { ...rec('9', 'd', 0, 0), saving: null };
    const h = headlineSavings([rec('1', 'a', 10, 10, 'inconclusive'), rec('2', 'b', 30, 30, 'atrisk'), none], []);
    expect(h.estimatedUnvalidated.mid).toBe(10);
  });
});

describe('headline: validated money states its volume provenance (audit C-2)', () => {
  it('multiplies the measured per-call saving by the stated volume and labels an assumed volume', () => {
    const h = headlineSavings([], [], [exp('a', 0.002, 10_000, 'default')]);
    expect(h.validated.monthlyUsd).toBeCloseTo(20, 9);
    expect(h.validated.entries[0]).toMatchObject({ siteId: 'a', perCallSavingUsd: 0.002, callsPerMonth: 10_000, volumeBasis: 'assumed' });
    expect(h.validated.includesAssumedVolume).toBe(true);
    expect(h.validated.label).toMatch(/assumed or unrecorded/);
    expect(h.validated.label).toMatch(/Not a verified monthly saving/);
  });

  it('distinguishes user-set and measured volumes, and only a non-assumed set loses the warning', () => {
    const user = headlineSavings([], [], [exp('a', 0.001, 50_000, 'user')]);
    expect(user.validated.entries[0].volumeBasis).toBe('user');
    expect(user.validated.includesAssumedVolume).toBe(false);
    const measured = headlineSavings([], [], [exp('a', 0.001, 50_000, 'usage'), exp('b', 0.01, 100, 'usage')]);
    expect(measured.validated.entries.map(e => e.volumeBasis)).toEqual(['measured', 'measured']);
    expect(measured.validated.monthlyUsd).toBeCloseTo(51, 9);
    expect(measured.validated.label).toMatch(/user-set or measured/);
  });

  it('counts one validated saving per call site (the best), so overlapping experiments are not added', () => {
    const h = headlineSavings([], [], [exp('a', 0.001, 1000), exp('a', 0.004, 1000), exp('b', 0.002, 1000)]);
    expect(h.validated.entries).toHaveLength(2);
    expect(h.validated.monthlyUsd).toBeCloseTo(4 + 2, 9);
  });

  it('removes a site from the estimate once it has validated savings', () => {
    const h = headlineSavings([rec('1', 'a', 100, 100), rec('2', 'b', 10, 10)], [], [exp('a', 0.01, 1000)]);
    expect(h.estimatedUnvalidated.mid).toBe(10);
  });

  it('ignores zero or negative savings', () => {
    expect(headlineSavings([], [], [exp('a', -0.01, 1000), exp('b', 0, 1000)]).validated.entries).toEqual([]);
  });

  it('falls back to ledger entries with an UNKNOWN volume basis, never presenting them as verified', () => {
    const h = headlineSavings([rec('1', 'a', 10, 20, 'proven')], [ledger('a', 17)]);
    expect(h.proven).toBe(17);
    expect(h.unvalidated).toBe(0);
    expect(h.validated.entries[0]).toMatchObject({ siteId: 'a', volumeBasis: 'unknown', monthlyUsd: 17, callsPerMonth: null });
    expect(h.validated.includesAssumedVolume).toBe(true);
  });
});

describe('site quality vocabulary', () => {
  const s = makeSite();
  const q = (...st: Recommendation['status'][]) =>
    siteQuality(
      s,
      st.map((x, i) => rec(`${i}`, s.id, 1, 1, x)),
    );
  it('ranks failed > validated > testing > inconclusive > unvalidated', () => {
    expect(q('unvalidated')).toBe('unvalidated');
    expect(q('unvalidated', 'inconclusive')).toBe('inconclusive');
    expect(q('inconclusive', 'testing')).toBe('testing');
    expect(q('testing', 'proven')).toBe('proven');
    expect(q('proven', 'atrisk')).toBe('atrisk');
  });
});
