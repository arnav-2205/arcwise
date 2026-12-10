import { describe, expect, it } from 'vitest';
import { detect, one } from './helpers';

interface Case {
  name: string;
  code: string;
  provider: string;
  api: string;
  model: string;
  extra?: Record<string, unknown>;
}

// One row per provider pattern. Every row must be found by the AST detector, with the model resolved.
const POSITIVE: Case[] = [
  {
    name: 'OpenAI chat.completions',
    code: `import OpenAI from 'openai';
const openai = new OpenAI();
export async function ask(q: string) {
  return openai.chat.completions.create({ model: 'gpt-4o', max_tokens: 300, messages: [{ role: 'user', content: q }] });
}`,
    provider: 'OpenAI',
    api: 'chat.completions',
    model: 'gpt-4o',
    extra: { maxTokens: 300, streaming: false },
  },
  {
    name: 'OpenAI chat.completions streaming',
    code: `import OpenAI from 'openai';
const openai = new OpenAI();
export async function ask(q: string) {
  return openai.chat.completions.create({ model: 'gpt-4o-mini', stream: true, messages: [] });
}`,
    provider: 'OpenAI',
    api: 'chat.completions',
    model: 'gpt-4o-mini',
    extra: { streaming: true },
  },
  {
    name: 'OpenAI responses',
    code: `import OpenAI from 'openai';
const client = new OpenAI();
export const go = () => client.responses.create({ model: 'gpt-5', input: 'hi' });`,
    provider: 'OpenAI',
    api: 'responses',
    model: 'gpt-5',
  },
  {
    name: 'OpenAI embeddings',
    code: `import OpenAI from 'openai';
const client = new OpenAI();
export const go = (t: string) => client.embeddings.create({ model: 'text-embedding-3-small', input: t });`,
    provider: 'OpenAI',
    api: 'embeddings',
    model: 'text-embedding-3-small',
  },
  {
    name: 'Anthropic messages.create',
    code: `import Anthropic from '@anthropic-ai/sdk';
const client = new Anthropic();
export async function go() {
  return client.messages.create({ model: 'claude-sonnet-4-20250514', max_tokens: 1024, messages: [] });
}`,
    provider: 'Anthropic',
    api: 'messages',
    model: 'claude-sonnet-4-20250514',
    extra: { maxTokens: 1024 },
  },
  {
    name: 'Anthropic messages.stream',
    code: `import Anthropic from '@anthropic-ai/sdk';
const client = new Anthropic();
export async function go() {
  return client.messages.stream({ model: 'claude-haiku-4-5', max_tokens: 100, messages: [] });
}`,
    provider: 'Anthropic',
    api: 'messages (stream)',
    model: 'claude-haiku-4-5',
    extra: { streaming: true },
  },
  {
    name: 'AI SDK generateText with openai()',
    code: `import { generateText } from 'ai';
import { openai } from '@ai-sdk/openai';
export async function go() {
  return generateText({ model: openai('gpt-4o'), prompt: 'x', maxTokens: 50 });
}`,
    provider: 'Vercel AI SDK',
    api: 'generateText',
    model: 'gpt-4o',
    extra: { maxTokens: 50 },
  },
  {
    name: 'AI SDK streamText with anthropic()',
    code: `import { streamText } from 'ai';
import { anthropic } from '@ai-sdk/anthropic';
export async function go() {
  return streamText({ model: anthropic('claude-sonnet-4-5'), prompt: 'x' });
}`,
    provider: 'Vercel AI SDK',
    api: 'streamText',
    model: 'claude-sonnet-4-5',
    extra: { streaming: true },
  },
  {
    name: 'AI SDK generateObject',
    code: `import { generateObject } from 'ai';
import { openai } from '@ai-sdk/openai';
export async function go() {
  return generateObject({ model: openai('gpt-4o'), schema: S, prompt: 'x' });
}`,
    provider: 'Vercel AI SDK',
    api: 'generateObject',
    model: 'gpt-4o',
  },
  {
    name: 'AI SDK embed and openai.embedding()',
    code: `import { embed } from 'ai';
import { openai } from '@ai-sdk/openai';
export async function go() {
  return embed({ model: openai.embedding('text-embedding-3-small'), value: 'x' });
}`,
    provider: 'Vercel AI SDK',
    api: 'embed',
    model: 'text-embedding-3-small',
  },
  {
    name: 'AI SDK embedMany under an import alias',
    code: `import { embedMany as many } from 'ai';
import { openai } from '@ai-sdk/openai';
export async function go() {
  return many({ model: openai.embedding('text-embedding-3-large'), values: [] });
}`,
    provider: 'Vercel AI SDK',
    api: 'embedMany',
    model: 'text-embedding-3-large',
  },
  {
    name: 'Google getGenerativeModel().generateContent',
    code: `import { GoogleGenerativeAI } from '@google/generative-ai';
const genAI = new GoogleGenerativeAI('k');
const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });
export async function go() {
  return model.generateContent('hi');
}`,
    provider: 'Google',
    api: 'generateContent',
    model: 'gemini-2.5-flash',
  },
  {
    name: 'Google getGenerativeModel inline chain',
    code: `import { GoogleGenerativeAI } from '@google/generative-ai';
const genAI = new GoogleGenerativeAI('k');
export async function go() {
  return genAI.getGenerativeModel({ model: 'gemini-2.5-flash-lite', generationConfig: { maxOutputTokens: 64 } }).generateContent('hi');
}`,
    provider: 'Google',
    api: 'generateContent',
    model: 'gemini-2.5-flash-lite',
    extra: { maxTokens: 64 },
  },
  {
    name: 'Google models.generateContent (new SDK)',
    code: `import { GoogleGenAI } from '@google/genai';
const ai = new GoogleGenAI({});
export async function go() {
  return ai.models.generateContent({ model: 'gemini-2.5-pro', contents: 'hi', config: { maxOutputTokens: 200 } });
}`,
    provider: 'Google',
    api: 'generateContent',
    model: 'gemini-2.5-pro',
    extra: { maxTokens: 200 },
  },
  {
    name: 'LangChain ChatOpenAI',
    code: `import { ChatOpenAI } from '@langchain/openai';
export const llm = new ChatOpenAI({ model: 'gpt-4o', maxTokens: 100 });`,
    provider: 'OpenAI (LangChain)',
    api: 'chat model',
    model: 'gpt-4o',
    extra: { maxTokens: 100 },
  },
  {
    name: 'LangChain ChatAnthropic',
    code: `import { ChatAnthropic } from '@langchain/anthropic';
export const llm = new ChatAnthropic({ model: 'claude-haiku-4-5' });`,
    provider: 'Anthropic (LangChain)',
    api: 'chat model',
    model: 'claude-haiku-4-5',
  },
  {
    name: 'LangChain ChatGoogleGenerativeAI',
    code: `import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
export const llm = new ChatGoogleGenerativeAI({ model: 'gemini-2.5-flash' });`,
    provider: 'Google (LangChain)',
    api: 'chat model',
    model: 'gemini-2.5-flash',
  },
  {
    name: 'litellm',
    code: `import litellm from 'litellm';
export async function go() { return litellm.completion({ model: 'gpt-4o-mini', messages: [] }); }`,
    provider: 'LiteLLM',
    api: 'completion',
    model: 'gpt-4o-mini',
  },
  {
    name: 'fetch to api.openai.com',
    code: `export async function go() {
  return fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'gpt-4o', max_tokens: 10, messages: [] }) });
}`,
    provider: 'OpenAI',
    api: 'raw request',
    model: 'gpt-4o',
    extra: { maxTokens: 10 },
  },
  {
    name: 'fetch to api.anthropic.com',
    code: `export async function go() {
  return fetch('https://api.anthropic.com/v1/messages', { method: 'POST', body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 10, messages: [] }) });
}`,
    provider: 'Anthropic',
    api: 'raw request',
    model: 'claude-haiku-4-5',
  },
  {
    name: 'fetch to generativelanguage.googleapis.com',
    code: `export async function go() {
  return fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent', { method: 'POST', body: '{}' });
}`,
    provider: 'Google',
    api: 'raw request',
    model: 'dynamic',
  },
  {
    name: 'axios.post to OpenRouter',
    code: `import axios from 'axios';
export async function go() {
  return axios.post('https://openrouter.ai/api/v1/chat/completions', { model: 'openai/gpt-4o-mini', messages: [] });
}`,
    provider: 'OpenRouter',
    api: 'raw request',
    model: 'openai/gpt-4o-mini',
  },
  {
    name: 'fetch to Groq',
    code: `export const go = () => fetch('https://api.groq.com/openai/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'llama-3.3-70b-versatile' }) });`,
    provider: 'Groq',
    api: 'raw request',
    model: 'llama-3.3-70b-versatile',
  },
  {
    name: 'fetch to Together',
    code: `export const go = () => fetch('https://api.together.xyz/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'x/y' }) });`,
    provider: 'Together',
    api: 'raw request',
    model: 'x/y',
  },
  {
    name: 'fetch to DeepSeek',
    code: `export const go = () => fetch('https://api.deepseek.com/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'deepseek-chat' }) });`,
    provider: 'DeepSeek',
    api: 'raw request',
    model: 'deepseek-chat',
  },
  {
    name: 'fetch to Mistral',
    code: `export const go = () => fetch('https://api.mistral.ai/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'mistral-small-latest' }) });`,
    provider: 'Mistral',
    api: 'raw request',
    model: 'mistral-small-latest',
  },
  {
    name: 'fetch to xAI',
    code: `export const go = () => fetch('https://api.x.ai/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'grok-3' }) });`,
    provider: 'xAI',
    api: 'raw request',
    model: 'grok-3',
  },
  {
    name: 'fetch to Perplexity',
    code: `export const go = () => fetch('https://api.perplexity.ai/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'sonar' }) });`,
    provider: 'Perplexity',
    api: 'raw request',
    model: 'sonar',
  },
  {
    name: 'fetch to Fireworks',
    code: `export const go = () => fetch('https://api.fireworks.ai/inference/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'accounts/f/m' }) });`,
    provider: 'Fireworks',
    api: 'raw request',
    model: 'accounts/f/m',
  },
  {
    name: 'OpenAI SDK with an OpenRouter baseURL',
    code: `import OpenAI from 'openai';
const client = new OpenAI({ baseURL: 'https://openrouter.ai/api/v1', apiKey: process.env.KEY });
export const go = () => client.chat.completions.create({ model: 'anthropic/claude-sonnet-4', messages: [] });`,
    provider: 'OpenRouter',
    api: 'chat.completions',
    model: 'anthropic/claude-sonnet-4',
  },
  {
    name: 'OpenAI SDK with a baseURL held in a constant (Groq)',
    code: `import OpenAI from 'openai';
const BASE = 'https://api.groq.com/openai/v1';
const client = new OpenAI({ baseURL: BASE });
export const go = () => client.chat.completions.create({ model: 'llama-3.3-70b-versatile', messages: [] });`,
    provider: 'Groq',
    api: 'chat.completions',
    model: 'llama-3.3-70b-versatile',
  },
  {
    name: 'self-hosted OpenAI-compatible path',
    code: `export const go = () => fetch('https://llm.internal.example.com/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'local' }) });`,
    provider: 'OpenAI-compatible',
    api: 'raw request',
    model: 'local',
  },
];

describe('TypeScript call-site detection (AST): provider patterns', () => {
  for (const c of POSITIVE) {
    it(`finds ${c.name}`, async () => {
      const sites = await detect({ 'src/a.ts': c.code });
      expect(sites).toHaveLength(1);
      const s = sites[0];
      expect(s.provider).toBe(c.provider);
      expect(s.api).toBe(c.api);
      expect(s.model).toBe(c.model);
      expect(s.facts.detector).toBe('typescript-ast');
      for (const [k, v] of Object.entries(c.extra ?? {})) expect((s as unknown as Record<string, unknown>)[k], k).toEqual(v);
    });
  }
});

describe('TypeScript call-site detection (AST): things that are not LLM calls', () => {
  const NEGATIVE: [string, string][] = [
    [
      'prisma .messages.create without an LLM SDK',
      `const prisma = db(); export const go = () => prisma.messages.create({ data: { text: 'x' } });`,
    ],
    [
      '.messages.create with an Anthropic import but database arguments',
      `import Anthropic from '@anthropic-ai/sdk';
export const go = (db: any) => db.messages.create({ data: { text: 'x' } });`,
    ],
    [
      'stripe customers.create',
      `import Stripe from 'stripe'; const s = new Stripe('k'); export const go = () => s.customers.create({ email: 'a@b.c' });`,
    ],
    ['generic .create(', `export const go = (repo: any) => repo.create({ name: 'x', model: 'Widget' });`],
    ['chat.completions look-alike with no SDK and no model', `export const go = (x: any) => x.chat.completions.create({ id: 1 });`],
    ['fetch to an ordinary API', `export const go = () => fetch('https://example.com/api/users', { method: 'POST' });`],
    [
      'axios.post to a messages endpoint that is not v1/messages',
      `import axios from 'axios'; export const go = () => axios.post('/api/messages', { text: 'x' });`,
    ],
    [
      'generateText that is not from the ai package',
      `import { generateText } from './util'; export const go = () => generateText({ model: 'x' });`,
    ],
    ['generateText with no import at all', `export const go = () => generateText({ model: 'x' });`],
    ['embed from another library', `import { embed } from 'some-vector-lib'; export const go = () => embed({ model: 'x', value: 'y' });`],
    ['new ChatMessage without langchain', `export const m = new ChatMessage({ text: 'x' });`],
    ['commented-out call', `// await openai.chat.completions.create({ model: 'gpt-4o' });\nexport const x = 1;`],
    ['call in a string', "export const doc = 'openai.chat.completions.create({ model: gpt-4o })';"],
    ['generateContent without a Google SDK', `export const go = (r: any) => r.generateContent({ title: 'x' });`],
  ];
  for (const [name, code] of NEGATIVE) {
    it(`ignores ${name}`, async () => {
      expect(await detect({ 'src/a.ts': code })).toHaveLength(0);
    });
  }

  it('skips test files', async () => {
    const code = `import OpenAI from 'openai'; const c = new OpenAI(); export const go = () => c.chat.completions.create({ model: 'gpt-4o', messages: [] });`;
    expect(await detect({ 'src/a.test.ts': code })).toHaveLength(0);
  });
});

describe('loop ancestry (real syntax tree)', () => {
  const wrap = (body: string, extra = '') => `import OpenAI from 'openai';
const c = new OpenAI();
${extra}
export async function run(items: string[]) {
${body}
}`;
  const call = `await c.chat.completions.create({ model: 'gpt-4o', messages: [] })`;
  const cases: [string, string, boolean][] = [
    ['for...of body', `for (const i of items) { ${call}; }`, true],
    ['classic for body', `for (let i = 0; i < items.length; i++) { ${call}; }`, true],
    ['while body', `while (items.length) { ${call}; items.pop(); }`, true],
    ['forEach callback', `items.forEach(async i => { ${call}; });`, true],
    ['map callback inside Promise.all', `await Promise.all(items.map(async i => ${call}));`, true],
    ['reduce callback', `await items.reduce(async (a, i) => { await a; return ${call}; }, Promise.resolve());`, true],
    ['nested loop in a branch', `if (items.length) { for (const i of items) { if (i) { ${call}; } } }`, true],
    ['straight line', `${call};`, false],
    ['fixed Promise.all of two calls (not per item)', `await Promise.all([${call}, ${call}]);`, false],
    ['loop that only builds the input', `const xs = []; for (const i of items) xs.push(i); ${call};`, false],
    [
      'for-of iterable expression',
      `for (const x of [await c.chat.completions.create({ model: 'gpt-4o', messages: [] })]) { void x; }`,
      false,
    ],
  ];
  for (const [name, body, expected] of cases) {
    it(`${name}: inLoop=${expected}`, async () => {
      const s = await one(wrap(body));
      expect(s?.inLoop).toBe(expected);
    });
  }

  it('does not look past a named function boundary', async () => {
    const code = `import OpenAI from 'openai';
const c = new OpenAI();
export async function ask(x: string) { return c.chat.completions.create({ model: 'gpt-4o', messages: [] }); }
export async function all(items: string[]) { for (const i of items) await ask(i); }`;
    const s = await one(code);
    expect(s?.fn).toBe('ask');
    expect(s?.inLoop).toBe(false);
  });
});

describe('model resolution', () => {
  it('resolves a const in the same file', async () => {
    const s = await one(`import OpenAI from 'openai';
const MODEL = 'gpt-4o-mini';
const c = new OpenAI();
export const go = () => c.chat.completions.create({ model: MODEL, messages: [] });`);
    expect(s).toMatchObject({ model: 'gpt-4o-mini', modelResolved: 'literal' });
  });

  it('resolves a constant imported from another file', async () => {
    const sites = await detect({
      'src/config.ts': `export const CHAT_MODEL = 'gpt-4.1-mini';`,
      'src/a.ts': `import OpenAI from 'openai';
import { CHAT_MODEL } from './config';
const c = new OpenAI();
export const go = () => c.chat.completions.create({ model: CHAT_MODEL, messages: [] });`,
    });
    expect(sites[0]).toMatchObject({ model: 'gpt-4.1-mini', modelResolved: 'constant' });
  });

  it('resolves a member of an imported config object, through a re-export', async () => {
    const sites = await detect({
      'src/config.ts': `export const CONFIG = { llm: { model: 'gpt-5-mini' } };`,
      'src/index.ts': `export * from './config';`,
      'src/a.ts': `import OpenAI from 'openai';
import { CONFIG } from './index';
const c = new OpenAI();
export const go = () => c.chat.completions.create({ model: CONFIG.llm.model, messages: [] });`,
    });
    // Nested member access is resolved one level at a time through const objects.
    expect(sites[0].model).toBe('gpt-5-mini');
  });

  it('resolves env defaults', async () => {
    const s = await one(`import OpenAI from 'openai';
const c = new OpenAI();
export const go = () => c.chat.completions.create({ model: process.env.MODEL ?? 'gpt-4o', messages: [] });`);
    expect(s).toMatchObject({ model: 'gpt-4o', modelResolved: 'env-default' });
  });

  it('resolves an env default held in a const', async () => {
    const s = await one(`import OpenAI from 'openai';
const MODEL = process.env.LLM_MODEL || 'gpt-4o-mini';
const c = new OpenAI();
export const go = () => c.chat.completions.create({ model: MODEL, messages: [] });`);
    expect(s).toMatchObject({ model: 'gpt-4o-mini', modelResolved: 'env-default' });
  });

  it('follows a spread of a params object', async () => {
    const s = await one(`import OpenAI from 'openai';
const base = { model: 'gpt-4o', max_tokens: 77 };
const c = new OpenAI();
export const go = () => c.chat.completions.create({ ...base, messages: [] });`);
    expect(s).toMatchObject({ model: 'gpt-4o', maxTokens: 77 });
  });

  it('reads a params object passed by name', async () => {
    const s = await one(`import OpenAI from 'openai';
const c = new OpenAI();
export const go = () => { const params = { model: 'gpt-4o', max_tokens: 12, messages: [] }; return c.chat.completions.create(params); };`);
    expect(s).toMatchObject({ model: 'gpt-4o', maxTokens: 12 });
  });

  it('reports dynamic models honestly', async () => {
    const s = await one(`import OpenAI from 'openai';
const c = new OpenAI();
export const go = (model: string) => c.chat.completions.create({ model, messages: [] });`);
    expect(s).toMatchObject({ model: 'dynamic', modelResolved: 'dynamic' });
  });

  it('does not treat a template with substitutions as a literal model', async () => {
    const s = await one(`import OpenAI from 'openai';
const c = new OpenAI();
export const go = (v: string) => c.chat.completions.create({ model: \`gpt-\${v}\`, messages: [] });`);
    expect(s?.modelResolved).toBe('dynamic');
  });

  it('resolves max_tokens from a numeric const', async () => {
    const s = await one(`import OpenAI from 'openai';
const LIMIT = 1_500;
const c = new OpenAI();
export const go = () => c.chat.completions.create({ model: 'gpt-4o', max_tokens: LIMIT, messages: [] });`);
    expect(s?.maxTokens).toBe(1500);
  });
});

describe('prompt resolution and provenance', () => {
  it('resolves a system prompt imported from another file and records where it came from', async () => {
    const sites = await detect({
      'src/prompts.ts': `export const SYSTEM = \`You are a careful support agent.
Always answer in JSON.\`;`,
      'src/a.ts': `import OpenAI from 'openai';
import { SYSTEM } from './prompts';
const c = new OpenAI();
export const go = (q: string) => c.chat.completions.create({ model: 'gpt-4o', messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: q }] });`,
    });
    const s = sites[0];
    expect(s.systemPrompt?.text).toContain('careful support agent');
    expect(s.systemPrompt?.source).toBe('constant SYSTEM in src/prompts.ts');
    expect(s.systemPrompt?.static).toBe(true);
    expect(s.facts.promptOrigin).toEqual({ file: 'src/prompts.ts', lines: [1, 2] });
  });

  it('reads system / instructions / systemInstruction keys', async () => {
    const a = await one(`import Anthropic from '@anthropic-ai/sdk';
const c = new Anthropic();
export const go = () => c.messages.create({ model: 'claude-haiku-4-5', max_tokens: 10, system: 'Be terse.', messages: [] });`);
    expect(a?.systemPrompt).toMatchObject({ text: 'Be terse.', source: 'inline' });
    const b = await one(`import OpenAI from 'openai';
const c = new OpenAI();
export const go = () => c.responses.create({ model: 'gpt-5', instructions: 'Answer in French.', input: 'x' });`);
    expect(b?.systemPrompt?.text).toBe('Answer in French.');
  });

  it('marks templates with substitutions as not static', async () => {
    const s = await one(`import OpenAI from 'openai';
const c = new OpenAI();
export const go = (name: string) => c.chat.completions.create({ model: 'gpt-4o', messages: [{ role: 'system', content: \`Hello \${name}, be kind.\` }] });`);
    expect(s?.systemPrompt).toMatchObject({ text: 'Hello {{name}}, be kind.', static: false });
  });

  it('reads a prompt file from disk', async () => {
    const sites = await detect(
      {
        'src/a.ts': `import fs from 'node:fs';
import OpenAI from 'openai';
const c = new OpenAI();
const SYSTEM = fs.readFileSync('prompts/support.md', 'utf8');
export const go = () => c.chat.completions.create({ model: 'gpt-4o', messages: [{ role: 'system', content: SYSTEM }] });`,
      },
      { 'prompts/support.md': 'Line one.\nLine two.\nLine three.' },
    );
    expect(sites[0].systemPrompt?.source).toBe('file prompts/support.md');
    expect(sites[0].facts.promptOrigin).toEqual({ file: 'prompts/support.md', lines: [1, 3] });
  });

  it('finds a system message built before the call (LangChain tuple and push)', async () => {
    const s = await one(`import OpenAI from 'openai';
const c = new OpenAI();
export async function go(q: string) {
  const messages: { role: string; content: string }[] = [];
  messages.push({ role: 'system', content: 'Only reply with a single word.' });
  messages.push({ role: 'user', content: q });
  return c.chat.completions.create({ model: 'gpt-4o', messages });
}`);
    expect(s?.systemPrompt?.text).toBe('Only reply with a single word.');
    expect(s?.facts.classifyTask).toBe(true);
  });
});

describe('source line ranges', () => {
  it('records the 1-based start and end line of the call', async () => {
    const s = await one(`import OpenAI from 'openai';

const c = new OpenAI();
export async function go() {
  const r = await c.chat.completions.create({
    model: 'gpt-4o',
    messages: [],
  });
  return r;
}`);
    expect(s?.lines).toEqual([5, 8]);
    expect(s?.fn).toBe('go');
  });
});

describe('privacy: no raw arguments, redacted prompts (audit S-6)', () => {
  const fakeKey = ['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz123456'].join('-');

  it('redacts secrets inside prompt text', async () => {
    const s = await one(`import OpenAI from 'openai';
const c = new OpenAI();
const SYSTEM = \`Use the key ${fakeKey} when calling the billing tool. Be brief.\`;
export const go = () => c.chat.completions.create({ model: 'gpt-4o', messages: [{ role: 'system', content: SYSTEM }] });`);
    expect(s?.systemPrompt).toBeTruthy();
    expect(s?.systemPrompt?.text).not.toContain(fakeKey);
    expect(s?.systemPrompt?.text).toContain('billing tool');
  });

  it('redacts secrets in prompts found by the Python detector too', async () => {
    const [s] = await detect({
      'app/a.py': `from openai import OpenAI
client = OpenAI()
SYSTEM = "Use the key ${fakeKey} for billing and be brief."
def go(q):
    return client.chat.completions.create(model="gpt-4o", messages=[{"role": "system", "content": SYSTEM}, {"role": "user", "content": q}])
`,
    });
    expect(s.systemPrompt?.text).not.toContain(fakeKey);
  });

  it('never persists raw call arguments', async () => {
    const marker = 'UNIQUE-USER-CONTENT-MARKER-9f3a';
    const sites = await detect({
      'src/a.ts': `import OpenAI from 'openai';
const c = new OpenAI();
export const go = () => c.chat.completions.create({ model: 'gpt-4o', messages: [{ role: 'user', content: '${marker}' }] });`,
      'app/a.py': `from openai import OpenAI
client = OpenAI()
def go():
    return client.chat.completions.create(model="gpt-4o", messages=[{"role": "user", "content": "${marker}"}])
`,
    });
    expect(sites).toHaveLength(2);
    for (const s of sites) {
      expect(s.argsText).toBeUndefined();
      expect(JSON.stringify(s)).not.toContain(marker);
    }
  });

  it('keeps only a hash of the user-content expression, equal for equal inputs', async () => {
    const code = (fn: string) => `import OpenAI from 'openai';
const c = new OpenAI();
export const ${fn} = (t: string) => c.chat.completions.create({ model: 'gpt-4o', messages: [{ role: 'user', content: t.body }] });`;
    const [a, b] = await detect({ 'src/a.ts': code('a'), 'src/b.ts': code('b') });
    expect(a.facts.userContentSig).toMatch(/^[0-9a-f]{12}$/);
    expect(a.facts.userContentSig).toBe(b.facts.userContentSig);
  });
});

describe('derived facts', () => {
  it('detects JSON.parse of the reply, existing structured output and caching without storing text', async () => {
    const parsing = await one(`import OpenAI from 'openai';
const c = new OpenAI();
export async function go() { const r = await c.chat.completions.create({ model: 'gpt-4o', messages: [] }); return JSON.parse(r.choices[0].message.content ?? '{}'); }`);
    expect(parsing?.facts.parsesJson).toBe(true);
    expect(parsing?.facts.structuredOutputConfigured).toBe(false);
    const structured = await one(`import OpenAI from 'openai';
const c = new OpenAI();
export async function go() { const r = await c.chat.completions.create({ model: 'gpt-4o', response_format: { type: 'json_schema', json_schema: {} }, messages: [] }); return JSON.parse(r.choices[0].message.content ?? '{}'); }`);
    expect(structured?.facts.structuredOutputConfigured).toBe(true);
    const cached = await one(`import Anthropic from '@anthropic-ai/sdk';
const c = new Anthropic();
export const go = () => c.messages.create({ model: 'claude-sonnet-4', max_tokens: 5, system: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral' } }], messages: [] });`);
    expect(cached?.facts.cacheConfigured).toBe(true);
  });

  it('detects timeouts and the official-SDK retry default', async () => {
    const s = await one(`import OpenAI from 'openai';
const c = new OpenAI();
export const go = () => c.chat.completions.create({ model: 'gpt-4o', messages: [] }, { timeout: 5000 });`);
    expect(s).toMatchObject({ hasTimeout: true, hasRetry: true });
    const raw = await one(`export const go = () => fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', body: '{}' });`);
    expect(raw).toMatchObject({ hasTimeout: false, hasRetry: false });
  });
});
