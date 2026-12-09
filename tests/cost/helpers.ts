import path from 'node:path';
import type { CallSite } from '../../lib/types';
import { buildStructure } from '../../server/engine/parse';
import type { SourceFile } from '../../server/engine/source';
import { detectCallSites } from '../../server/engine/tokenwise/detect';
import type { DetectedSite, SiteFacts } from '../../server/engine/tokenwise/types';

const LANG: Record<string, string> = {
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.js': 'JavaScript',
  '.mjs': 'JavaScript',
  '.py': 'Python',
};

/** Runs the detector over in-memory files. Keys are repo-relative paths. */
export async function detect(files: Record<string, string>, extraText: Record<string, string> = {}): Promise<DetectedSite[]> {
  const list: SourceFile[] = Object.entries(files).map(([p, text]) => ({
    path: p,
    text,
    language: LANG[path.posix.extname(p)] ?? 'Text',
    isTest: /\.test\./.test(p),
  }));
  const structure = buildStructure(list);
  return detectCallSites({ files: list, structure, readText: async rel => extraText[rel] ?? null });
}

export const one = async (code: string, file = 'src/a.ts'): Promise<DetectedSite | undefined> => (await detect({ [file]: code }))[0];

const baseFacts: SiteFacts = {
  cacheConfigured: false,
  historyPassed: false,
  classifyTask: false,
  parsesJson: false,
  structuredOutputConfigured: false,
  difficultySignal: false,
  userContentSig: null,
  promptOrigin: null,
  detector: 'typescript-ast',
  inputBasis: { systemPromptTokens: 0, userTokensAssumed: 250, kind: 'chat' },
  outputBasis: 'general-heuristic',
};

/** A hand-built call site for cost and recommendation tests. */
export function makeSite(over: Omit<Partial<CallSite>, 'facts'> & { facts?: Partial<SiteFacts> } = {}): CallSite & { facts: SiteFacts } {
  const { facts, ...rest } = over;
  return {
    id: 'src/x.ts#run',
    file: 'src/x.ts',
    fn: 'run',
    lines: [1, 5],
    provider: 'OpenAI',
    api: 'chat.completions',
    model: 'gpt-4o',
    modelResolved: 'literal',
    inLoop: false,
    maxTokens: null,
    streaming: false,
    tools: false,
    hasTimeout: true,
    hasRetry: true,
    systemPrompt: null,
    inputTokens: 250,
    outputTokens: 400,
    outputTokensSource: 'task-guess',
    callsPerMonth: 10_000,
    callsSource: 'default',
    flags: [],
    quality: 'unvalidated',
    ...rest,
    facts: { ...baseFacts, ...facts },
  } as CallSite & { facts: SiteFacts };
}
