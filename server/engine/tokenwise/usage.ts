// Usage import: OpenAI / Anthropic usage CSV exports, and Langfuse, Helicone or OpenTelemetry GenAI JSON.
// Rows are aggregated per model; volumes and average tokens replace estimates for call sites on that model.
// Numbers that come from an import are MEASURED (provenance 'measured'), as opposed to estimated from code.

export interface ModelUsage {
  model: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

export interface UsageLimits {
  /** Maximum size of the uploaded text in bytes. */
  maxBytes: number;
  /** Maximum number of records (CSV rows or JSON items). */
  maxRows: number;
  /** Maximum number of distinct model names. */
  maxModels: number;
}

export const DEFAULT_USAGE_LIMITS: UsageLimits = { maxBytes: 5 * 1024 * 1024, maxRows: 200_000, maxModels: 500 };

export type UsageErrorCode =
  'empty' | 'too-large' | 'too-many-rows' | 'too-many-models' | 'invalid-json' | 'unrecognised-json' | 'no-model-column' | 'no-usable-rows';

/** A problem with the uploaded file that the user can fix. The message is safe to show. */
export class UsageImportError extends Error {
  constructor(
    readonly code: UsageErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'UsageImportError';
  }
}

export interface UsageParseResult {
  format: string;
  models: ModelUsage[];
  /** Records read (including skipped ones). */
  rows: number;
  /** All numbers in this result come from usage data. */
  provenance: 'measured';
  /** Records that could not be used, with the reason counted per kind. */
  skipped: { noModel: number; invalid: number };
  warnings: string[];
}

function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [],
    cell = '',
    q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') q = false;
      else cell += c;
      continue;
    }
    if (c === '"') q = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      cell = '';
      if (row.some(x => x !== '')) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some(x => x !== '')) rows.push(row);
  const [head, ...body] = rows;
  if (!head) return [];
  const keys = head.map(h => h.trim().toLowerCase());
  return body.map(r => Object.fromEntries(keys.map((k, i) => [k, r[i] ?? ''])));
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const pick = (o: Record<string, unknown>, names: string[]): unknown => {
  for (const n of names) {
    if (o[n] !== undefined && o[n] !== '') return o[n]; // flat keys such as "gen_ai.request.model"
    const v = n.split('.').reduce<unknown>((a, k) => asRecord(a)?.[k], o);
    if (v !== undefined && v !== '') return v;
  }
  return undefined;
};

/** 0 when absent, null when present but not a non-negative finite number. */
function count(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return 0;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

const MODEL = [
  'model',
  'model_name',
  'model_id',
  'request_model',
  'gen_ai.request.model',
  'attributes.gen_ai.request.model',
  'request.model',
  'body.model',
];
const IN = [
  'input_tokens',
  'prompt_tokens',
  'n_context_tokens_total',
  'usage_input_tokens',
  'input tokens',
  'usage.input',
  'usage.input_tokens',
  'usage.prompt_tokens',
  'gen_ai.usage.input_tokens',
  'attributes.gen_ai.usage.input_tokens',
  'prompt_tokens_used',
];
const OUT = [
  'output_tokens',
  'completion_tokens',
  'n_generated_tokens_total',
  'usage_output_tokens',
  'output tokens',
  'usage.output',
  'usage.output_tokens',
  'usage.completion_tokens',
  'gen_ai.usage.output_tokens',
  'attributes.gen_ai.usage.output_tokens',
  'completion_tokens_used',
];
const REQ = ['num_model_requests', 'requests', 'request_count', 'n_requests', 'count'];

interface OtelSpan {
  scopeSpans?: { spans?: unknown[] }[];
}

function jsonRecords(data: unknown): Record<string, unknown>[] {
  const root = asRecord(data);
  const arr: unknown = Array.isArray(data)
    ? data
    : root && Array.isArray(root.data)
      ? root.data
      : root && Array.isArray(root.observations)
        ? root.observations
        : root && Array.isArray(root.spans)
          ? root.spans
          : root && Array.isArray(root.resourceSpans)
            ? (root.resourceSpans as OtelSpan[]).flatMap(r => r.scopeSpans?.flatMap(s => s.spans ?? []) ?? [])
            : null;
  if (!Array.isArray(arr)) {
    throw new UsageImportError(
      'unrecognised-json',
      'The JSON is not a usage export. Expected an array, or an object with "data", "observations", "spans" or "resourceSpans".',
    );
  }
  const out: Record<string, unknown>[] = [];
  for (const item of arr) {
    const r = asRecord(item);
    if (!r) {
      out.push({});
      continue;
    }
    // OpenTelemetry attributes as [{key, value:{stringValue|intValue}}]
    if (Array.isArray(r.attributes)) {
      const attrs: Record<string, unknown> = {};
      for (const a of r.attributes as unknown[]) {
        const rec = asRecord(a);
        const val = asRecord(rec?.value);
        if (rec && typeof rec.key === 'string') attrs[rec.key] = val ? Object.values(val)[0] : undefined;
      }
      out.push({ ...r, ...attrs });
    } else out.push(r);
  }
  return out;
}

export function parseUsage(name: string, text: string, limits: UsageLimits = DEFAULT_USAGE_LIMITS): UsageParseResult {
  if (typeof text !== 'string' || !text.trim()) throw new UsageImportError('empty', 'The file is empty.');
  if (Buffer.byteLength(text, 'utf8') > limits.maxBytes) {
    throw new UsageImportError(
      'too-large',
      `The file is larger than ${(limits.maxBytes / 1024 / 1024).toFixed(0)} MB. Export a shorter date range.`,
    );
  }
  let records: Record<string, unknown>[];
  let format: string;
  const trimmed = text.trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let data: unknown;
    try {
      data = JSON.parse(trimmed);
    } catch (e) {
      throw new UsageImportError(
        'invalid-json',
        `The file looks like JSON but could not be parsed: ${e instanceof Error ? e.message : 'syntax error'}.`,
      );
    }
    records = jsonRecords(data);
    format =
      /otel|telemetry/i.test(name) || records.some(r => 'gen_ai.request.model' in r)
        ? 'OpenTelemetry GenAI'
        : /helicone/i.test(name)
          ? 'Helicone'
          : 'Langfuse / JSON';
  } else {
    records = parseCsv(text);
    if (records.length && !MODEL.some(m => m in records[0])) {
      throw new UsageImportError('no-model-column', `The CSV has no model column. Expected one of: ${MODEL.slice(0, 4).join(', ')}.`);
    }
    format = records.some(r => 'n_context_tokens_total' in r || 'num_model_requests' in r) ? 'OpenAI usage CSV' : 'Anthropic / usage CSV';
  }
  if (records.length > limits.maxRows) {
    throw new UsageImportError(
      'too-many-rows',
      `The file has ${records.length.toLocaleString('en-US')} rows; the limit is ${limits.maxRows.toLocaleString('en-US')}. Export a shorter date range.`,
    );
  }

  const by = new Map<string, ModelUsage>();
  const skipped = { noModel: 0, invalid: 0 };
  for (const r of records) {
    const model = String(pick(r, MODEL) ?? '').trim();
    if (!model) {
      skipped.noModel++;
      continue;
    }
    const reqs = count(pick(r, REQ));
    const inp = count(pick(r, IN));
    const out = count(pick(r, OUT));
    if (model.length > 200 || reqs === null || inp === null || out === null) {
      skipped.invalid++;
      continue;
    }
    const u = by.get(model) ?? { model, requests: 0, inputTokens: 0, outputTokens: 0 };
    u.requests += reqs || 1;
    u.inputTokens += inp;
    u.outputTokens += out;
    by.set(model, u);
    if (by.size > limits.maxModels)
      throw new UsageImportError('too-many-models', `The file names more than ${limits.maxModels} different models.`);
  }
  if (!by.size) {
    throw new UsageImportError(
      'no-usable-rows',
      'No rows with a model name and valid token counts were found. Arcwise reads OpenAI or Anthropic usage CSV, Langfuse, Helicone and OpenTelemetry GenAI JSON.',
    );
  }
  const warnings: string[] = [];
  if (skipped.noModel)
    warnings.push(
      `${skipped.noModel} row${skipped.noModel === 1 ? '' : 's'} had no model name and ${skipped.noModel === 1 ? 'was' : 'were'} ignored.`,
    );
  if (skipped.invalid)
    warnings.push(
      `${skipped.invalid} row${skipped.invalid === 1 ? '' : 's'} had a negative or non-numeric count (or an overlong model name) and ${skipped.invalid === 1 ? 'was' : 'were'} ignored.`,
    );
  return { format, models: [...by.values()], rows: records.length, provenance: 'measured', skipped, warnings };
}
