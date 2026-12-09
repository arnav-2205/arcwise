import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Analysis } from '../../lib/types';
import { NullLlm } from '../../server/engine/llm';
import { newAnalysis, runPipeline } from '../../server/engine/pipeline';
import { loadFixture } from '../../server/engine/source';
import type { CostRecommendation, SiteFacts } from '../../server/engine/tokenwise/types';

const offline = (async () => {
  throw new Error('offline in tests');
}) as unknown as typeof fetch;

async function analyse(name: string): Promise<Analysis> {
  const a = newAnalysis(`sample/${name}`, 'main', 'fixture');
  await runPipeline(a, {
    load: () => loadFixture(path.resolve('fixtures', name), { maxFiles: 20000, maxMb: 500 }),
    save: async () => {},
    emit: () => {},
    llm: new NullLlm(),
    fetchImpl: offline,
  });
  return a;
}

describe('fixture analyses through the upgraded cost engine', () => {
  it('helpdesk: no raw arguments persisted, facts and explanations present, everything unvalidated', async () => {
    const a = await analyse('helpdesk');
    expect(a.callSites).toHaveLength(6);
    for (const s of a.callSites) {
      expect(s.argsText).toBeUndefined();
      const facts = (s as unknown as { facts?: SiteFacts }).facts;
      expect(facts?.detector).toBe('typescript-ast');
    }
    // The classify prompt is parsed as JSON in the same function and no schema is requested
    const recs = a.recommendations as unknown as CostRecommendation[];
    expect(recs.some(r => r.kind === 'structured-output' && r.siteId === 'lib/ai/classify.ts#classifyTicket')).toBe(true);
    expect(recs.every(r => r.status === 'unvalidated' && r.explanation.assumptions.length > 0)).toBe(true);
    // The 12k-token support prompt is read from a file: its origin is recorded
    const draft = a.callSites.find(s => s.id === 'lib/ai/draft.ts#draftReply')!;
    expect(draft.systemPrompt?.source).toBe('file prompts/support.md');
    expect((draft as unknown as { facts: SiteFacts }).facts.promptOrigin?.file).toBe('prompts/support.md');
  });

  it('fastapi-support: the regex path still finds both Python call sites', async () => {
    const a = await analyse('fastapi-support');
    expect(a.callSites.map(s => (s as unknown as { facts: SiteFacts }).facts.detector)).toEqual(['regex', 'regex']);
    expect(a.callSites.find(s => s.fn === 'tag_tickets')?.inLoop).toBe(true);
  });
});
