import { describe, expect, it } from 'vitest';
import type { GraphEdge, GraphNode } from '../../lib/types';
import { llmExplain } from '../../server/engine/explain';
import type { Llm, LlmRequest, LlmUsage } from '../../server/engine/llm';

// Audit C-8: the explanation path had never been executed. These tests drive it with a scripted fake model (no network).

const node = (id: string): GraphNode =>
  ({
    id,
    language: 'typescript',
    layer: 'service',
    loc: 10,
    sideEffects: [],
    summary: `structural summary of ${id}`,
    plain: 'structural',
    summarySource: 'structure',
    hash: id,
  }) as unknown as GraphNode;

const edges: GraphEdge[] = [{ from: 'a.ts', to: 'b.ts' } as unknown as GraphEdge];
const files = new Map([
  ['a.ts', 'export const a = 1;'],
  ['b.ts', 'export const b = 2;'],
]);

class ScriptedLlm implements Llm {
  available = true;
  readonly requests: LlmRequest[] = [];
  constructor(private readonly reply: (req: LlmRequest, n: number) => string | Error) {}
  modelFor(): string {
    return 'fake-model';
  }
  async complete(req: LlmRequest): Promise<{ text: string; usage: LlmUsage }> {
    this.requests.push(req);
    const r = this.reply(req, this.requests.length);
    if (r instanceof Error) throw r;
    return { text: r, usage: { inputTokens: 100, outputTokens: 20 } };
  }
}

const usage = () => ({ inputTokens: 0, outputTokens: 0 });

describe('llmExplain', () => {
  it('writes model summaries onto the nodes, keeps only real file paths in flows, and counts usage', async () => {
    const llm = new ScriptedLlm(req =>
      req.tier === 'bulk'
        ? JSON.stringify({
            files: [
              { path: 'a.ts', summary: 'A does a thing.', plain: 'It does a thing.' },
              { path: 'does-not-exist.ts', summary: 'ignored', plain: 'ignored' },
            ],
          })
        : JSON.stringify({
            description: 'A small app.',
            flows: [{ name: 'Main', description: 'Main flow', steps: ['a.ts', 'b.ts', 'invented.ts'] }],
          }),
    );
    const nodes = [node('a.ts'), node('b.ts')];
    const u = usage();
    const r = await llmExplain({ llm, usage: u, repo: 'o/r', nodes, edges, files, maxFiles: 10 });
    expect(nodes[0]!.summary).toBe('A does a thing.');
    expect(nodes[0]!.summarySource).toBe('llm');
    expect(nodes[1]!.summarySource).toBe('structure'); // the model did not mention b.ts
    expect(r.description).toBe('A small app.');
    expect(r.flows?.[0]?.steps).toEqual(['a.ts', 'b.ts']); // the invented path is dropped
    expect(u.inputTokens).toBeGreaterThan(0);
  });

  it('sends repository text inside <repository> tags (untrusted data) and redacts secrets', async () => {
    const llm = new ScriptedLlm(() => '{"files":[]}');
    const secret = 'sk-ant-api03-Zq8LmN2xKpR7vTb4YcW9dH3fJs6Ga1Ue5Xo0iBnMwQ';
    const withSecret = new Map([['a.ts', `const key = '${secret}';`]]);
    await llmExplain({ llm, usage: usage(), repo: 'o/r', nodes: [node('a.ts')], edges: [], files: withSecret, maxFiles: 10 });
    const all = llm.requests.map(r => `${r.system}\n${r.user}\n${r.cachedContext ?? ''}`).join('\n');
    expect(all).toContain('<repository>');
    expect(all).not.toContain(secret);
  });

  it('leaves structural summaries and returns no description when the model fails or replies with junk', async () => {
    const llm = new ScriptedLlm((_req, n) => (n % 2 ? new Error('provider down') : 'this is not json'));
    const nodes = [node('a.ts'), node('b.ts')];
    const r = await llmExplain({ llm, usage: usage(), repo: 'o/r', nodes, edges, files, maxFiles: 10 });
    expect(nodes.every(n => n.summarySource === 'structure')).toBe(true);
    expect(nodes[0]!.summary).toBe('structural summary of a.ts');
    expect(r).toEqual({ description: null, flows: null });
    // each call is retried once before giving up
    expect(llm.requests.length).toBeGreaterThanOrEqual(2);
  });

  it('rejects a reply that breaks the schema instead of storing it', async () => {
    const llm = new ScriptedLlm(req =>
      req.tier === 'bulk' ? JSON.stringify({ files: [{ path: 'a.ts', summary: 'x'.repeat(501), plain: 'ok' }] }) : '{}',
    );
    const nodes = [node('a.ts')];
    await llmExplain({ llm, usage: usage(), repo: 'o/r', nodes, edges: [], files, maxFiles: 10 });
    expect(nodes[0]!.summarySource).toBe('structure');
  });

  it('only sends the most-imported files when maxFiles is smaller than the repository', async () => {
    const llm = new ScriptedLlm(() => '{"files":[]}');
    const nodes = [node('a.ts'), node('b.ts')]; // a.ts imports b.ts, so b.ts has the higher in-degree
    await llmExplain({ llm, usage: usage(), repo: 'o/r', nodes, edges, files, maxFiles: 1 });
    const bulk = llm.requests.filter(r => r.tier === 'bulk');
    expect(bulk).toHaveLength(1);
    expect(bulk[0]!.user).toContain('path="b.ts"');
    expect(bulk[0]!.user).not.toContain('path="a.ts"');
  });
});
