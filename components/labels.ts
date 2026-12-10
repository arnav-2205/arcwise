// Honest labels for money and quality. One vocabulary everywhere (see lib/savings.ts):
//   estimated     computed from token counts and an assumed volume; says nothing about quality
//   measured      volume and tokens come from imported usage data
//   validated     an experiment supports non-inferiority within its margin (Quality 'proven')
//   inconclusive  tested, evidence insufficient
//   failed        tested, quality loss shown (Quality 'atrisk')
// The words "verified" and "proven" are never used for an estimate or for an assumed monthly volume.
import type { CallSite, Quality, Recommendation, ValidationReport } from '../lib/types';
import type { ValidatedEntry, ValidatedSaving, VolumeBasis } from '../lib/savings';

export type Evidence = 'estimated' | 'measured' | 'validated' | 'inconclusive' | 'failed' | 'testing';

export const EVIDENCE_LABEL: Record<Evidence, string> = {
  estimated: 'Estimated',
  measured: 'Measured',
  validated: 'Validated',
  inconclusive: 'Inconclusive',
  failed: 'Failed',
  testing: 'Testing',
};

/** Pill class (existing theme classes) for each evidence level. */
export const EVIDENCE_CLASS: Record<Evidence, string> = {
  estimated: 'est',
  measured: 'unvalidated',
  validated: 'proven',
  inconclusive: 'inconclusive',
  failed: 'atrisk',
  testing: 'testing',
};

export const evidenceOfQuality = (q: Quality): Evidence =>
  q === 'proven'
    ? 'validated'
    : q === 'atrisk'
      ? 'failed'
      : q === 'inconclusive'
        ? 'inconclusive'
        : q === 'testing'
          ? 'testing'
          : 'estimated';

/** Monthly cost of a call site is "measured" only when both volume and output tokens come from usage data. */
export const siteCostEvidence = (s: Pick<CallSite, 'callsSource' | 'outputTokensSource'>): Evidence =>
  s.callsSource === 'usage' && s.outputTokensSource === 'usage' ? 'measured' : 'estimated';

/** Text for where a call volume came from. */
export function volumeBasisText(basis: VolumeBasis | CallSite['callsSource'], calls?: number | null): string {
  const n = calls != null ? `${Math.round(calls).toLocaleString('en-US')} calls/month` : 'an unrecorded monthly volume';
  switch (basis) {
    case 'usage':
    case 'measured':
      return `at ${n} (from usage data)`;
    case 'user':
      return `at ${n} (set by you)`;
    case 'default':
    case 'assumed':
      return `at ${n} (assumed)`;
    default:
      return calls != null ? `at ${n} (volume basis not recorded)` : 'at an unrecorded monthly volume';
  }
}

/** Whether the price used for this call site is unverified. Reads optional fields, so older analyses simply return false. */
export function priceUnverified(s: CallSite): boolean {
  const extra = s as CallSite & { priceStatus?: string; pricing?: { verification?: string; status?: string } };
  if (extra.priceStatus === 'unverified') return true;
  if (extra.pricing?.verification === 'unverified' || extra.pricing?.status === 'unverified') return true;
  return s.flags.some(f => /price unverified/i.test(f));
}

/** Outcome of a validation report. Uses an explicit `decision` when the server provides one (v2), else `passed`. */
export function validationOutcome(v: ValidationReport): Exclude<Evidence, 'estimated' | 'measured' | 'testing'> {
  const d = (v as ValidationReport & { decision?: string }).decision;
  if (d === 'validated' || d === 'inconclusive' || d === 'failed') return d;
  return v.passed ? 'validated' : 'failed';
}

/** Experiments attached to an analysis, when the API sends them. Tolerates absence (returns []). */
export function experimentsOf(a: object): ValidatedSaving[] {
  const x = a as { validatedSavings?: unknown; experiments?: unknown };
  const list = Array.isArray(x.validatedSavings) ? x.validatedSavings : Array.isArray(x.experiments) ? x.experiments : [];
  return list.filter(
    (e): e is ValidatedSaving =>
      !!e &&
      typeof e === 'object' &&
      typeof (e as ValidatedSaving).siteId === 'string' &&
      typeof (e as ValidatedSaving).perCallSavingUsd === 'number',
  );
}

export interface MoneyLine {
  evidence: Evidence | 'none';
  /** USD per month: a range for estimates, a single value for validated money. */
  low?: number;
  high?: number;
  /** Short qualifier after the amount, e.g. "per month, estimated". */
  note: string;
}

/**
 * How to present a recommendation's money. Validated money needs a validation report or an experiment entry;
 * its monthly figure always states the volume basis.
 */
export function recMoney(r: Recommendation, v?: ValidationReport | null, entry?: ValidatedEntry | null, site?: CallSite | null): MoneyLine {
  if (r.status === 'atrisk') return { evidence: 'failed', note: 'not counted: quality dropped in the replay' };
  if (r.status === 'inconclusive')
    return {
      evidence: 'inconclusive',
      ...(r.saving ? { low: r.saving.low, high: r.saving.high } : {}),
      note: 'not counted: the replay could not show quality held',
    };
  if (r.status === 'proven') {
    if (entry)
      return {
        evidence: 'validated',
        low: entry.monthlyUsd,
        high: entry.monthlyUsd,
        note: `per month ${volumeBasisText(entry.volumeBasis, entry.callsPerMonth)}`,
      };
    if (v) {
      const basis = site?.callsSource ?? null;
      const vol = basis ? volumeBasisText(basis, site?.callsPerMonth) : volumeBasisText('unknown' as VolumeBasis, null);
      return { evidence: 'validated', low: v.monthlySaving, high: v.monthlySaving, note: `per month, measured per call, ${vol}` };
    }
    return { evidence: 'validated', note: 'quality held; no saving amount recorded' };
  }
  if (r.status === 'testing')
    return { evidence: 'testing', ...(r.saving ? { low: r.saving.low, high: r.saving.high } : {}), note: 'replay running; estimate only' };
  if (!r.saving) return { evidence: 'none', note: 'no saving claimed' };
  return { evidence: 'estimated', low: r.saving.low, high: r.saving.high, note: 'per month, estimated, not yet validated' };
}

/** Plain text of a MoneyLine; `fmt` formats USD. */
export function moneyText(m: MoneyLine, fmt: (usd: number) => string): string {
  if (m.low == null || m.high == null) return m.note[0].toUpperCase() + m.note.slice(1);
  const amount = m.low === m.high ? fmt(m.low) : `${fmt(m.low)} to ${fmt(m.high)}`;
  return `${amount} ${m.note}`;
}

/** Labels for assumption bases in Recommendation.explanation. */
export const ASSUMPTION_BASIS: Record<string, string> = {
  assumed: 'assumed',
  'from-code': 'read from the code',
  user: 'set by you',
  measured: 'measured from usage',
};
