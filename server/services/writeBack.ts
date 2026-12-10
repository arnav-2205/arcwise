/**
 * Writes cost changes made on the legacy document (volume edits, usage imports, prompt rewrites) back to the
 * normalised tables, in one transaction. Recommendations keep their row ids (experiments hang off them); a
 * recommendation that disappears is deleted only if no experiment was ever run for it.
 */
import { and, eq, inArray, notExists, sql } from 'drizzle-orm';
import type { Analysis } from '../../lib/types';
import { siteMonthlyCost } from '../engine/tokenwise/costmodel';
import type { DataLayer } from '../db';
import type { Db } from '../db/client';
import { evaluationExperiments, llmCallSites, recommendations } from '../db/schema';
import type { Assembled } from './assembler';
import { qualityToDb, recommendationInput } from './legacyMap';

export async function writeBackCost(data: DataLayer, before: Assembled, after: Analysis): Promise<void> {
  const analysisId = before.index.detail.id;
  const { siteRowIds, recSiteRowIds } = before.index;
  await data.handle.db.transaction(async txRaw => {
    const tx = txRaw as unknown as Db;
    for (const s of after.callSites) {
      const rowId = siteRowIds.get(s.id);
      if (!rowId) continue;
      await tx
        .update(llmCallSites)
        .set({
          callsPerMonth: s.callsPerMonth,
          callsSource: s.callsSource,
          costBasis: s.callsSource === 'usage' ? 'measured' : 'estimated',
          inputTokens: s.inputTokens,
          outputTokens: s.outputTokens,
          outputTokensSource: s.outputTokensSource,
          monthlyCostUsd: siteMonthlyCost(s),
          flags: s.flags,
          quality: s.quality,
        })
        .where(and(eq(llmCallSites.id, rowId), eq(llmCallSites.analysisId, analysisId)));
    }

    const keep = new Set<string>();
    for (const r of after.recommendations) {
      const input = recommendationInput(r);
      if (!input) continue;
      const values = {
        kind: input.kind,
        title: input.title,
        detail: input.detail ?? '',
        savingLow: input.savingLow ?? null,
        savingHigh: input.savingHigh ?? null,
        assumptions: input.assumptions ?? null,
        qualityRisk: input.qualityRisk,
        confidence: input.confidence ?? null,
        status: qualityToDb(r.status),
        change: input.change ?? null,
        candidate: input.candidate ?? null,
        replayable: input.replayable ?? false,
      };
      if (recSiteRowIds.has(r.id)) {
        keep.add(r.id);
        await tx
          .update(recommendations)
          .set(values)
          .where(and(eq(recommendations.id, r.id), eq(recommendations.analysisId, analysisId)));
        continue;
      }
      const callSiteId = siteRowIds.get(r.siteId);
      if (!callSiteId) continue;
      await tx.insert(recommendations).values({ analysisId, callSiteId, ...values });
    }

    const removed = [...recSiteRowIds.keys()].filter(id => !keep.has(id));
    if (removed.length) {
      await tx.delete(recommendations).where(
        and(
          eq(recommendations.analysisId, analysisId),
          inArray(recommendations.id, removed),
          notExists(
            tx
              .select({ one: sql`1` })
              .from(evaluationExperiments)
              .where(eq(evaluationExperiments.recommendationId, recommendations.id)),
          ),
        ),
      );
    }
  });
}
