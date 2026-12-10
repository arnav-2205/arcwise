import { describe, expect, it } from 'vitest';
import { detect } from './helpers';

const py = async (code: string) => detect({ 'app/a.py': code });

describe('Python call-site detection (regex path)', () => {
  const POSITIVE: [string, string, string, string, string][] = [
    [
      'OpenAI chat.completions',
      `from openai import OpenAI
client = OpenAI()
def ask(q):
    return client.chat.completions.create(model="gpt-4o", max_tokens=50, messages=[{"role": "user", "content": q}])
`,
      'OpenAI',
      'chat.completions',
      'gpt-4o',
    ],
    [
      'Anthropic messages.create',
      `import anthropic
client = anthropic.Anthropic()
def ask(q):
    return client.messages.create(model="claude-haiku-4-5", max_tokens=50, messages=[])
`,
      'Anthropic',
      'messages',
      'claude-haiku-4-5',
    ],
    [
      'litellm.completion',
      `import litellm
def ask(q):
    return litellm.completion(model="gpt-4o-mini", messages=[])
`,
      'LiteLLM',
      'completion',
      'gpt-4o-mini',
    ],
    [
      'Google generate_content',
      `import google.generativeai as genai
model = genai.GenerativeModel("gemini-2.5-flash")
def ask(q):
    return model.generate_content(q)
`,
      'Google',
      'generateContent',
      'gemini-2.5-flash',
    ],
    [
      'requests.post to OpenRouter',
      `import requests
def ask(q):
    return requests.post("https://openrouter.ai/api/v1/chat/completions", json={"model": "openai/gpt-4o-mini", "messages": []})
`,
      'OpenRouter',
      'raw request',
      'dynamic',
    ],
    [
      'OpenAI with env default model',
      `import os
from openai import OpenAI
client = OpenAI()
def ask(q):
    return client.chat.completions.create(model=os.getenv("MODEL", "gpt-4o"), messages=[])
`,
      'OpenAI',
      'chat.completions',
      'gpt-4o',
    ],
  ];
  for (const [name, code, provider, api, model] of POSITIVE) {
    it(`finds ${name}`, async () => {
      const sites = await py(code);
      expect(sites).toHaveLength(1);
      expect(sites[0]).toMatchObject({ provider, api, model });
      expect(sites[0].facts.detector).toBe('regex');
    });
  }

  it('ignores non-LLM .create( calls and look-alikes', async () => {
    expect(await py(`def f(db):\n    return db.users.create(name="x")\n`)).toHaveLength(0);
    expect(await py(`from django.db import models\ndef f():\n    return Message.objects.create(text="x")\n`)).toHaveLength(0);
    expect(await py(`import requests\ndef f():\n    return requests.post("https://example.com/hook", json={})\n`)).toHaveLength(0);
    expect(await py(`def f(client):\n    return client.messages.create(text="x")\n`)).toHaveLength(0);
    expect(await py(`# client.chat.completions.create(model="gpt-4o")\nx = 1\n`)).toHaveLength(0);
  });

  it('detects loops by indentation and comprehension', async () => {
    const loop = await py(`from openai import OpenAI
client = OpenAI()
def run(items):
    for i in items:
        client.chat.completions.create(model="gpt-4o", messages=[])
`);
    expect(loop[0].inLoop).toBe(true);
    const comp = await py(`from openai import OpenAI
client = OpenAI()
def run(items):
    return [client.chat.completions.create(model="gpt-4o", messages=[]) for i in items]
`);
    expect(comp[0].inLoop).toBe(true);
    const flat = await py(`from openai import OpenAI
client = OpenAI()
def run(items):
    for i in items:
        pass
    return client.chat.completions.create(model="gpt-4o", messages=[])
`);
    expect(flat[0].inLoop).toBe(false);
  });

  it('records the line range and derives facts without keeping arguments', async () => {
    const [s] = await py(`from openai import OpenAI
import json
client = OpenAI()
def ask(q):
    r = client.chat.completions.create(
        model="gpt-4o",
        messages=[{"role": "user", "content": q}],
    )
    return json.loads(r.choices[0].message.content)
`);
    expect(s.lines).toEqual([5, 8]);
    expect(s.facts.parsesJson).toBe(true);
    expect(s.argsText).toBeUndefined();
  });
});
