import type { CallSite, LedgerEntry, Recommendation } from './types';

/** Mid-point of a saving range. */
export const mid = (s: { low: number; high: number }) => (s.low + s.high) / 2;

/**
 * Vocabulary (never blur these):
 *   estimated    a saving computed from token counts and an assumed volume. Says nothing about quality.
 *   validated    an experiment supports non-inferiority within its declared margin (Quality 'proven' in this codebase).
 *   inconclusive tested, evidence insufficient.   failed: tested, quality loss shown (Quality 'atrisk').
 */

/** One validated experiment, as needed to price it: the saving per call is measured, the volume is not necessarily. */
export interface ValidatedSaving {
  siteId: string;
  recId: string;
  /** Measured per-call saving in USD (baseline cost per call minus candidate cost per call). */
  perCallSavingUsd: number;
  callsPerMonth: number;
  /** Where callsPerMonth came from. 'default' is an assumption. */
  callsSource: CallSite['callsSource'];
}

export type VolumeBasis = 'assumed' | 'user' | 'measured' | 'unknown';

export interface ValidatedEntry {
  siteId: string;
  recId: string | null;
  perCallSavingUsd: number | null;
  callsPerMonth: number | null;
  volumeBasis: VolumeBasis;
  monthlyUsd: number;
}

export interface Headline {
  /** Legacy: sum of ledger entries. Same value as validated.monthlyUsd when the ledger is the only source. */
  proven: number;
  /** Legacy: sum of the best estimate per call site (mid of the range). Same value as estimatedUnvalidated.mid. */
  unvalidated: number;
  /** Estimates only. Best recommendation per call site, so overlapping ideas on one call are never added up. */
  estimatedUnvalidated: { low: number; high: number; mid: number; siteCount: number; provenance: 'estimated' };
  /**
   * Money backed by an experiment decision of 'validated': per-call saving (measured) x a stated volume.
   * `volumeBasis` says whether that volume was assumed, set by the user, or measured from usage; a monthly figure
   * with an assumed volume is "at N calls/month", never a verified monthly saving.
   */
  validated: {
    monthlyUsd: number;
    entries: ValidatedEntry[];
    /** True when any entry's volume is an assumption (or unknown). */
    includesAssumedVolume: boolean;
    label: string;
  };
}

/**
 * Headline savings without double counting: for each call site take only the best recommendation (by mid saving).
 * Validated money comes only from experiments (or, for older data, ledger entries whose volume basis is unknown).
 */
export function headlineSavings(recs: Recommendation[], ledger: LedgerEntry[], experiments: ValidatedSaving[] = []): Headline {
  const proven = ledger.reduce((a, e) => a + e.monthlySaving, 0);

  // Best validated saving per site, from experiments
  const bySite = new Map<string, ValidatedEntry>();
  for (const e of experiments) {
    const monthly = e.perCallSavingUsd * e.callsPerMonth;
    if (!(monthly > 0)) continue;
    const basis: VolumeBasis = e.callsSource === 'usage' ? 'measured' : e.callsSource === 'user' ? 'user' : 'assumed';
    const prev = bySite.get(e.siteId);
    if (!prev || monthly > prev.monthlyUsd) {
      bySite.set(e.siteId, {
        siteId: e.siteId,
        recId: e.recId,
        perCallSavingUsd: e.perCallSavingUsd,
        callsPerMonth: e.callsPerMonth,
        volumeBasis: basis,
        monthlyUsd: monthly,
      });
    }
  }
  // Ledger entries for sites without an experiment record: the volume is not recorded, so its basis is unknown
  const ledgerBest = new Map<string, LedgerEntry>();
  for (const l of ledger) {
    const prev = ledgerBest.get(l.siteId);
    if (!prev || l.monthlySaving > prev.monthlySaving) ledgerBest.set(l.siteId, l);
  }
  for (const [siteId, l] of ledgerBest) {
    if (bySite.has(siteId)) continue;
    bySite.set(siteId, {
      siteId,
      recId: l.recId,
      perCallSavingUsd: null,
      callsPerMonth: null,
      volumeBasis: 'unknown',
      monthlyUsd: l.monthlySaving,
    });
  }
  const entries = [...bySite.values()];
  const validatedSites = new Set(entries.map(e => e.siteId));
  for (const l of ledger) validatedSites.add(l.siteId);

  const best = new Map<string, { low: number; high: number }>();
  for (const r of recs) {
    if (!r.saving || r.status === 'atrisk' || r.status === 'proven' || validatedSites.has(r.siteId)) continue;
    const prev = best.get(r.siteId);
    if (!prev || mid(r.saving) > mid(prev)) best.set(r.siteId, r.saving);
  }
  const low = [...best.values()].reduce((a, b) => a + b.low, 0);
  const high = [...best.values()].reduce((a, b) => a + b.high, 0);
  const estMid = [...best.values()].reduce((a, b) => a + mid(b), 0);

  const assumed = entries.some(e => e.volumeBasis === 'assumed' || e.volumeBasis === 'unknown');
  return {
    proven,
    unvalidated: estMid,
    estimatedUnvalidated: { low, high, mid: estMid, siteCount: best.size, provenance: 'estimated' },
    validated: {
      monthlyUsd: entries.reduce((a, e) => a + e.monthlyUsd, 0),
      entries,
      includesAssumedVolume: assumed,
      label: assumed
        ? 'Measured per-call saving at an assumed or unrecorded monthly volume. Not a verified monthly saving.'
        : 'Measured per-call saving at a user-set or measured monthly volume.',
    },
  };
}

/** Quality of a call site: failed beats validated beats running beats inconclusive beats unvalidated. */
export function siteQuality(site: CallSite, recs: Recommendation[]): CallSite['quality'] {
  const mine = recs.filter(r => r.siteId === site.id);
  if (mine.some(r => r.status === 'atrisk')) return 'atrisk';
  if (mine.some(r => r.status === 'proven')) return 'proven';
  if (mine.some(r => r.status === 'testing')) return 'testing';
  if (mine.some(r => r.status === 'inconclusive')) return 'inconclusive';
  return 'unvalidated';
}
