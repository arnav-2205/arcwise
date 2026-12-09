// Ledger arithmetic. The per-call saving is MEASURED; the monthly figure multiplies it by an ASSUMED (or imported) volume
// and always carries the provenance of that volume (audit finding C-2).
import type { CallSite } from '../../../lib/types';
import type { EvaluationSummary } from '../../contracts/evaluation';

export interface LedgerEntryDraft {
  /** Measured: (baseline average cost per call) - (candidate average cost per call), from tokens seen in the replay. May be negative. */
  perCallSavingUsd: number;
  /** The volume the monthly figure assumes. */
  assumedMonthlyCalls: number;
  /** Where that volume came from: the default guess, the user's input, or imported usage data. */
  volumeSource: CallSite['callsSource'];
  /** perCallSavingUsd x assumedMonthlyCalls. Only true if the volume holds; label it that way everywhere. */
  monthlyIfVolumeHolds: number;
  /** True only when the statistical gate validated non-inferiority; otherwise the saving is not "proven". */
  qualityValidated: boolean;
}

export function ledgerEntryFrom(
  summary: Pick<EvaluationSummary, 'costUsd' | 'decision'>,
  site: Pick<CallSite, 'callsPerMonth' | 'callsSource'>,
): LedgerEntryDraft {
  const perCallSavingUsd = summary.costUsd.baselinePerCall - summary.costUsd.candidatePerCall;
  return {
    perCallSavingUsd,
    assumedMonthlyCalls: site.callsPerMonth,
    volumeSource: site.callsSource,
    monthlyIfVolumeHolds: perCallSavingUsd * site.callsPerMonth,
    qualityValidated: summary.decision === 'validated',
  };
}
