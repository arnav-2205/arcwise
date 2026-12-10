// LLM risk review for the riskiest files. Findings are kept only if the quoted code exists at the cited lines.
// Everything sent to the model is passed through redactForLlm and wrapped in <repository> tags with the
// untrusted-content notice. Failures are reported as warnings, never swallowed (audit C-6).
import { z } from 'zod';
import type { Finding, GraphEdge, GraphNode } from '../../../lib/types';
import { UNTRUSTED_NOTICE, completeJson, type Llm, type LlmUsage } from '../llm';
import { redactForLlm } from '../../security/redact';
import { stableId } from '../../security/stableId';

const Review = z.object({
  findings: z
    .array(
      z.object({
        title: z.string().max(140),
        severity: z.enum(['critical', 'high', 'medium', 'low']),
        confidence: z.enum(['high', 'medium', 'low']),
        category: z.string().max(40),
        startLine: z.number().int().positive(),
        endLine: z.number().int().positive(),
        quote: z.string().min(3),
        why: z.string().max(600),
      }),
    )
    .max(5),
});

export const REVIEW_SYSTEM =
  'You review source files for concrete ways they can fail in production: unhandled errors, race conditions, bad input, resource leaks, unsafe use of model output. Report only issues you can point to in the given lines, with an exact quote copied from those lines. Reply with JSON {"findings":[{"title","severity","confidence","category","startLine","endLine","quote","why"}]}. An empty list is a fine answer.';

export interface ReviewOptions {
  llm: Llm;
  usage: LlmUsage;
  nodes: GraphNode[];
  edges: GraphEdge[];
  files: Map<string, string>;
  ruleFindings: Finding[];
  limit?: number;
}

export interface ReviewResult {
  findings: Finding[];
  /** Human-readable problems (model errors, skipped files). Empty when everything worked. */
  warnings: string[];
  /** Files sent to the model and files whose review failed. */
  reviewed: number;
  failed: number;
}

/** Builds the user message for one file. Exported so tests can inspect exactly what would be sent. */
export function buildReviewPrompt(node: GraphNode, text: string, edges: GraphEdge[]): string {
  const numbered = redactForLlm(text)
    .split('\n')
    .map((l, i) => `${i + 1}| ${l}`)
    .join('\n');
  const callers = edges
    .filter(e => e.to === node.id)
    .map(e => e.from)
    .slice(0, 10);
  const callees = edges
    .filter(e => e.from === node.id)
    .map(e => e.to)
    .slice(0, 10);
  const header = redactForLlm(`File: ${node.id}\nImported by: ${callers.join(', ') || 'none'}\nImports: ${callees.join(', ') || 'none'}`);
  return `${header}\n<repository>\n${numbered}\n</repository>`;
}

export async function reviewFiles(opts: ReviewOptions): Promise<ReviewResult> {
  const { llm, usage, nodes, edges, files, ruleFindings } = opts;
  const result: ReviewResult = { findings: [], warnings: [], reviewed: 0, failed: 0 };
  if (!llm.available) return result;
  const inDeg = new Map<string, number>();
  for (const e of edges) inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
  const hits = new Map<string, number>();
  for (const f of ruleFindings) hits.set(f.file, (hits.get(f.file) ?? 0) + 1);
  const score = (n: GraphNode): number => (hits.get(n.id) ?? 0) * 3 + (inDeg.get(n.id) ?? 0);
  const ranked = [...nodes].sort((a, b) => score(b) - score(a)).slice(0, opts.limit ?? 10);
  let tooLarge = 0;
  let lastError = '';
  for (const n of ranked) {
    const text = files.get(n.id);
    if (!text) continue;
    if (text.length > 40_000) {
      tooLarge++;
      continue;
    }
    result.reviewed++;
    let r: z.infer<typeof Review> | null = null;
    try {
      r = await completeJson(
        llm,
        { tier: 'deep', maxTokens: 2000, system: `${REVIEW_SYSTEM}\n\n${UNTRUSTED_NOTICE}`, user: buildReviewPrompt(n, text, edges) },
        Review,
        usage,
      );
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (!r) {
      result.failed++;
      continue;
    }
    for (const f of r.findings) {
      result.findings.push({
        id: stableId('ARC-LLM-100', n.id, f.quote),
        rule: 'llm-review',
        ruleId: 'ARC-LLM-100',
        kind: 'potential',
        source: 'llm',
        title: f.title,
        severity: f.severity,
        confidence: f.confidence,
        category: f.category,
        file: n.id,
        lines: [f.startLine, f.endLine],
        evidence: [f.quote],
        why: f.why,
      });
    }
  }
  if (result.failed > 0) {
    result.warnings.push(
      `AI review could not review ${result.failed} of ${result.reviewed} file${result.reviewed === 1 ? '' : 's'} (the model failed or returned an unusable reply)${lastError ? `: ${lastError}` : ''}. Rule-based findings are unaffected.`,
    );
  }
  if (tooLarge > 0) result.warnings.push(`AI review skipped ${tooLarge} file${tooLarge === 1 ? '' : 's'} larger than 40,000 characters.`);
  return result;
}

/** Findings only. Warnings, if wanted, are pushed to `opts.warnings`. Kept for existing callers. */
export async function llmReview(opts: ReviewOptions & { warnings?: string[] }): Promise<Finding[]> {
  const r = await reviewFiles(opts);
  opts.warnings?.push(...r.warnings);
  return r.findings;
}
