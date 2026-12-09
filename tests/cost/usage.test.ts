import { describe, expect, it } from 'vitest';
import { DEFAULT_USAGE_LIMITS, parseUsage, UsageImportError } from '../../server/engine/tokenwise/usage';

const fail = (fn: () => unknown): UsageImportError => {
  try {
    fn();
  } catch (e) {
    if (e instanceof UsageImportError) return e;
    throw e;
  }
  throw new Error('expected a UsageImportError');
};

describe('usage import: formats and provenance', () => {
  it('aggregates an OpenAI usage CSV and marks the numbers measured', () => {
    const csv = 'model,num_model_requests,n_context_tokens_total,n_generated_tokens_total\ngpt-4o,100,50000,2000\ngpt-4o,50,25000,1000\n';
    const r = parseUsage('usage.csv', csv);
    expect(r.format).toBe('OpenAI usage CSV');
    expect(r.models).toEqual([{ model: 'gpt-4o', requests: 150, inputTokens: 75000, outputTokens: 3000 }]);
    expect(r.provenance).toBe('measured');
    expect(r.warnings).toEqual([]);
  });

  it('reads Langfuse-style JSON, wrapped in data', () => {
    const r = parseUsage(
      'lf.json',
      JSON.stringify({
        data: [
          { model: 'gpt-4o-mini', usage: { input: 10, output: 2 } },
          { model: 'gpt-4o-mini', usage: { input: 30, output: 4 } },
        ],
      }),
    );
    expect(r.format).toBe('Langfuse / JSON');
    expect(r.models).toEqual([{ model: 'gpt-4o-mini', requests: 2, inputTokens: 40, outputTokens: 6 }]);
  });

  it('reads OpenTelemetry attribute lists', () => {
    const json = JSON.stringify({
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  attributes: [
                    { key: 'gen_ai.request.model', value: { stringValue: 'claude-haiku-4-5' } },
                    { key: 'gen_ai.usage.input_tokens', value: { intValue: 5 } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const r = parseUsage('x.json', json);
    expect(r.format).toBe('OpenTelemetry GenAI');
    expect(r.models[0]).toEqual({ model: 'claude-haiku-4-5', requests: 1, inputTokens: 5, outputTokens: 0 });
  });

  it('handles quoted CSV cells with commas and thousands separators', () => {
    const r = parseUsage('u.csv', 'model,requests,input_tokens,output_tokens\n"gpt-4o","1,200","3,000",10\n');
    expect(r.models[0]).toMatchObject({ requests: 1200, inputTokens: 3000, outputTokens: 10 });
  });
});

describe('usage import: validation with clear errors', () => {
  it('rejects empty input', () => {
    expect(fail(() => parseUsage('u.csv', '   \n')).code).toBe('empty');
  });

  it('rejects JSON that does not parse, naming the problem', () => {
    const e = fail(() => parseUsage('u.json', '[{"model": "x",'));
    expect(e.code).toBe('invalid-json');
    expect(e.message).toMatch(/could not be parsed/);
  });

  it('rejects JSON that is not a usage export', () => {
    const e = fail(() => parseUsage('u.json', '{"hello": "world"}'));
    expect(e.code).toBe('unrecognised-json');
    expect(e.message).toMatch(/resourceSpans/);
  });

  it('rejects a CSV with no model column', () => {
    const e = fail(() => parseUsage('u.csv', 'date,cost\n2026-01-01,5\n'));
    expect(e.code).toBe('no-model-column');
  });

  it('enforces the size limit before parsing', () => {
    const e = fail(() => parseUsage('u.csv', 'model,requests\n' + 'gpt-4o,1\n'.repeat(10), { ...DEFAULT_USAGE_LIMITS, maxBytes: 50 }));
    expect(e.code).toBe('too-large');
  });

  it('enforces the row limit', () => {
    const e = fail(() => parseUsage('u.csv', 'model,requests\n' + 'gpt-4o,1\n'.repeat(11), { ...DEFAULT_USAGE_LIMITS, maxRows: 10 }));
    expect(e.code).toBe('too-many-rows');
    expect(e.message).toMatch(/shorter date range/);
  });

  it('enforces the distinct-model limit', () => {
    const rows = Array.from({ length: 6 }, (_, i) => `m${i},1`).join('\n');
    expect(fail(() => parseUsage('u.csv', `model,requests\n${rows}\n`, { ...DEFAULT_USAGE_LIMITS, maxModels: 5 })).code).toBe(
      'too-many-models',
    );
  });

  it('skips rows with negative or non-numeric counts and reports them instead of summing nonsense', () => {
    const r = parseUsage('u.csv', 'model,requests,input_tokens,output_tokens\ngpt-4o,10,100,5\ngpt-4o,10,-50,5\ngpt-4o,10,abc,5\n,3,1,1\n');
    expect(r.models).toEqual([{ model: 'gpt-4o', requests: 10, inputTokens: 100, outputTokens: 5 }]);
    expect(r.skipped).toEqual({ noModel: 1, invalid: 2 });
    expect(r.warnings).toHaveLength(2);
    expect(r.rows).toBe(4);
  });

  it('fails with a clear message when no row is usable', () => {
    const e = fail(() => parseUsage('u.csv', 'model,requests,input_tokens\ngpt-4o,1,-5\n'));
    expect(e.code).toBe('no-usable-rows');
  });
});
