# A6a-cost: LLM call detection, pricing registry, cost model, recommendations

Owner: A6a-cost. Branch: `worktree-agent-ae7c818553634f45e`. Written 2026-12-09. Everything below was verified by running the commands listed under "Tests".

## What changed, file by file

| File | Responsibility |
|---|---|
| `server/engine/tokenwise/pricing.json` | The registry (schemaVersion 1, 40 models). Each entry carries `verification` and dates. |
| `server/engine/tokenwise/pricing.ts` | Zod schema, `createPriceBook`, `priceFor` / `lookupPrice` / `priceStatus`, `costPerCall`, `monthlyCost`, `monthlyCostOrNull`, `totalMonthlyCost`, `pricingAsOf`, `pricingStatus`, `stalePrices`, `unverifiedPrices`, `pricingReport`, `PRICES`, `REGISTRY`. |
| `server/engine/tokenwise/pricing-check.ts` | `npm run pricing:check`. Exit 1 when any entry is stale (>30 days) or unverified. |
| `server/engine/tokenwise/astdetect.ts` | TS/JS detection with `ts.createSourceFile` (syntax only, no Program). |
| `server/engine/tokenwise/detect.ts` | Orchestrator: AST path for TS/JS, the old regex path for Python and everything else, shared finishing step (ids, tokens, facts, redaction). `findPrompts`, `takeExpr`, `stringValue` unchanged in behaviour (prompt text now redacted). |
| `server/engine/tokenwise/providers.ts` | Provider hosts / OpenAI-compatible detection shared by both detectors. |
| `server/engine/tokenwise/types.ts` | `SiteFacts`, `DetectedSite`, `RawSite`, `CostRecommendation`, `RecommendationExplanation`. |
| `server/engine/tokenwise/costmodel.ts` | Cost model with provenance (`describeCost`), `siteCostPerCall`, `siteMonthlyCost`, `factsOf` (also upgrades pre-v2 analyses that still hold `argsText`). |
| `server/engine/tokenwise/analyzers.ts` | `redundantPairs`, `computeFlags`, `recommend` (recommendations v2), `withExplanation`, `duplicateInstructionTokens`, `siteCost`. |
| `server/engine/tokenwise/optimise.ts` | Prompt optimiser; now returns `warning?`, redacts, treats the prompt as data. |
| `server/engine/tokenwise/usage.ts` | Usage import with validation, limits, `UsageImportError`, `provenance: 'measured'`. |
| `lib/savings.ts` | `headlineSavings` (estimated vs validated, with volume provenance), `siteQuality` (adds `inconclusive`). |
| `server/cost.ts` | `recomputeCost`: keeps validation state, refreshes explanations. |
| `tests/cost/**` | 187 tests (see below). |

`tests/units.test.ts`: one assertion changed from `toEqual({ proven: 17, unvalidated: 0 })` to `toMatchObject(...)` because `headlineSavings` now returns extra fields. Intent unchanged.

## 1. Pricing registry

Entry: `{ id, aliases[], provider, currency:'USD', inputPerMTok, outputPerMTok, cachedInputPerMTok?, cacheWritePerMTok?, batchInputPerMTok?, batchOutputPerMTok?, contextWindow?, cheaperAlternative?, effectiveDate, source, verification: 'official-fetched'|'unverified', verifiedAt?, notes? }`.

Schema rules (all tested): official-fetched requires `verifiedAt`; unverified must not have one; prices finite and non-negative; cached price <= input price; ISO dates; `source` is a URL; unknown keys rejected; no duplicate ids or alias collisions across entries; `cheaperAlternative` must exist.

### What was actually fetched on 2026-12-09 (honest account)

| Provider | Page read | Result |
|---|---|---|
| Anthropic | `platform.claude.com/docs/en/about-claude/pricing` | Read in full. Updated/verified: claude-opus-4 (and Opus 4.1, registered as alias, same price), claude-sonnet-4, claude-sonnet-4-5, claude-haiku-4-5 (all four matched the old numbers). Added from the page: claude-sonnet-4-6, claude-opus-4-5, claude-opus-5, claude-opus-5-5, claude-sonnet-5, claude-sonnet-5-5, claude-haiku-5-5 (prompts <= 100k tokens only). Cache write = 5-minute write price; cache read as listed. |
| OpenAI | `openai.com/api/pricing/` had NO token prices (seat pricing only). Used `developers.openai.com/api/docs/pricing` | Verified (values equal the old numbers): gpt-4o, gpt-4o-mini, gpt-4.1, gpt-4.1-mini, gpt-5, gpt-5-mini, gpt-5-nano. Added: gpt-5.1, gpt-5.2, gpt-5.4, gpt-5.4-mini, gpt-5.4-nano, gpt-5.5, o3 (short-context <= 272K rates). The page lists many more models; only these were added. |
| Google | `ai.google.dev/gemini-api/docs/pricing` redirects to `aistudio.google.com/docs/pricing` | The tool returned the first 100,000 of 115,189 characters; the last 15,189 were NOT read. Verified: gemini-2.5-flash-lite (cached price corrected from 0.025 to 0.01; batch 0.05/0.20). Added: gemini-3.1-flash-lite, gemini-3-flash-preview, gemini-3.5-flash-lite, gemini-3.1-pro-preview (<= 200k prompt). gemini-2.5-pro / 2.5-flash / 2.0-flash were not in the part that was read. |

**Unverified (10 entries, `verification: 'unverified'`, still dated 2025-10-01):** gpt-4.1-nano, gpt-3.5-turbo, text-embedding-3-small, text-embedding-3-large, claude-3-7-sonnet, claude-3-5-sonnet, claude-3-5-haiku, gemini-2.5-pro, gemini-2.5-flash, gemini-2.0-flash. "Not found on the page that was read" is not evidence that a model is gone or that its price changed; they simply could not be confirmed.

Caveats an editor should know:
- For the seven new Anthropic ids the pricing page prints only display names ("Claude Sonnet 5.5"). The API ids are derived from the display name and the id style of existing entries; each such entry has a note saying so. Confirm against the models page before relying on the id.
- The pages give no "effective date". `effectiveDate` for fetched entries is the fetch date, and `verifiedAt` is the same day.
- Not modelled: Haiku 5.5 prices above 100k-token prompts; Gemini 3.x flash price changes on 2027-01-01 (those models were not added); long-context tiers; fast mode; data-residency multipliers; Gemini cache storage fees.

### Resolution (`priceFor`)
Normalise: lower-case, strip `models/`, `anthropic.`/`bedrock.`, a leading `provider/`, OpenRouter tags (`:free` ...), `-v1:0`; for `claude*` ids turn `3.5`/`4.5` into `3-5`/`4-5`. Then try, in order: exact id or alias, date suffix removed (`-YYYYMMDD`, `-YYYY-MM-DD`), `-latest` removed. **There is no prefix guessing any more** (the old code gave `gpt-5.4-pro` the price of `gpt-5.4`). If more than one entry matches a key, the result is `{status:'ambiguous', candidates, reason}` and `priceFor` returns null. Unknown models return null with a reason via `lookupPrice`.

### Helpers
```ts
priceFor('openai/gpt-4o-mini')            // { id: 'gpt-4o-mini', price: { input, output, cachedInput, cacheWrite, batchInput, batchOutput, cheaper, source, checked, verification, currency } } | null
lookupPrice('gpt-5.4-pro')                // { status: 'unknown', reason: '"gpt-5.4-pro" is not in the pricing registry.' }
priceStatus('gpt-3.5-turbo')              // 'unverified'   ('verified' | 'unverified' | 'unknown')
costPerCall('gpt-4o', 1250, 400)          // 0.007125  (null for unknown models)
costPerCall(model, inTok, outTok, cachedTok, { cacheWriteTokens, batch })
monthlyCost('gpt-4o', 10_000, 1250, 400)  // 71.25 (0 for unknown: legacy)   monthlyCostOrNull(...) // null for unknown
totalMonthlyCost(items)                   // { totalUsd, includedCount, excluded: [{ model, reason }] }
pricingAsOf()                             // '2026-12-09' (oldest VERIFIED date; string, as before)
pricingStatus()                           // { asOf, verifiedCount, unverifiedCount, unverifiedIds, staleIds }
pricingReport()                           // full per-model table with verification, ageDays, stale, warning (for the API)
```
`priceFor`, `costPerCall`, `monthlyCost` keep their signatures (A6b imports them). `costPerCall` gained optional trailing arguments only. Currency is always USD; conversion stays in the UI layer.

## 2. Cost model (provenance)

```
per call  = ( fresh x P_in + cached x P_cached + written x P_write + output x P_out ) / 1e6
            fresh + cached + written = input tokens
per month = per call x requests per month
batch: P_in, P_out replaced by batch prices; cached and write prices scaled by (batch input / input)
```
Estimated inputs: input tokens = static system-prompt tokens (`from-code`, `estimateTokens`) + 250 user-content tokens (`assumed`, `ASSUMED_USER_TOKENS`); embeddings assume 300. Output tokens = `min(max_tokens cap, heuristic)` where the heuristic is 20 for classification-style prompts and 400 otherwise (deliberately NOT "the cap if present": pricing a 4096 cap as the expected output would overstate cost by 10x; the basis string says when the cap was the binding number). Requests per month = 10,000 (`assumed`) unless `callsSource` is `user` or `usage`.

Caching: when the code marks the prompt cacheable (`cache_control`, `cachedContent`, `cacheControl`, in the call or its function), static prompt >= 1024 tokens, and the tokens are estimated, the model assumes a hit rate of 0.8: `cached = 0.8 x prompt`, `written = 0.2 x prompt`. OpenAI's automatic caching is not modelled (hit rate unknowable from code).

`describeCost(site)` returns every number with a provenance: `estimated` | `measured` (tokens are measured when `outputTokensSource === 'usage'`; the monthly figure is `measured` only when tokens AND volume come from usage), `requestsPerMonth.provenance` is `assumed | user | measured`, plus `priceStatus` and `priceNote`.

**Worked example (also a test, `tests/cost/costmodel.test.ts`):** gpt-4o, 1,000-token static prompt + 250 assumed user tokens = 1,250 input, 400 heuristic output, 10,000 requests: per call `(1250 x 2.5 + 400 x 10) / 1e6 = 0.007125`; per month `71.25` USD, `estimated`, volume `assumed`.
**Caching example:** claude-sonnet-4 (in 3, cached 0.3, write 3.75, out 15), 2,000-token cached prompt + 250 user, 400 out: `(250x3 + 1600x0.3 + 400x3.75 + 400x15) / 1e6 = 0.00873` per call.

## 3. Detection

TS/JS (`astdetect.ts`): callee path matching with provider evidence, so `prisma.messages.create({data})`, `stripe.customers.create`, `generateText` not imported from `ai`, `embed` from another library, `report.generateContent(...)` without a Google SDK are all rejected (tested). Anthropic `.messages.create` additionally needs a `model`/`max_tokens` key. AI SDK names must be imported from `ai` (aliases like `embedMany as many` work). Covered patterns: OpenAI `chat.completions`, `responses`, `embeddings`; Anthropic `messages.create/stream`; AI SDK `generateText/streamText/generateObject/streamObject/embed/embedMany`; Google `getGenerativeModel(...).generateContent` (inline, via const, or file-wide) and `models.generateContent`; LangChain `Chat*` constructors from `langchain`/`@langchain/*`; `litellm.completion`; `fetch/axios/axios.post/ky.post/got.post/client.post` to OpenAI, Anthropic, Google, OpenRouter, Groq, Together, DeepSeek, Mistral, xAI, Perplexity, Fireworks, or any host whose path ends `/chat/completions`, `/v1/messages`, `/completions`; OpenAI SDK with `baseURL` (also through a const).

Arguments are read structurally (object literal, params object held in a const, spreads, nested `config`/`generationConfig`): model, max tokens (literal or const/imported const), `stream: true`, `tools`, system prompt (`system`, `instructions`, `systemInstruction`, `role:'system'` messages, `new SystemMessage`, `['system', ...]`, messages built earlier in the function or file). Model and prompt resolution follows string literals, templates (substitutions become `{{expr}}`, prompt `static:false`), `+` concatenation, `.trim()`, `[...].join()`, consts, imported consts (including re-exports and `CONFIG.a.b`), `process.env.X ?? 'lit'`/`||`, `Deno.env.get`, `import.meta.env`, `fs.readFileSync('prompts/x.md')`. `modelResolved`: `literal` (inline or same-file const), `constant` (imported), `env-default`, `dynamic`.

`inLoop`: ancestry in the real tree: bodies of for / for-of / for-in / while / do, callbacks of map/forEach/flatMap/reduce/filter/some/every/find, and `Promise.all` over a computed collection. Stops at the nearest named function. `Promise.all([a(), b()])` (fixed list) is NOT a loop.

Per site, also recorded: 1-based `lines: [start, end]`, `systemPrompt.source` (`inline`, `constant X`, `constant X in path`, `file path`), `facts.promptOrigin` `{file, lines}`.

Python and every other language keep the existing regex path (`facts.detector: 'regex'`), still heuristic.

### Privacy (audit S-6)
`argsText` is never stored: detectors derive booleans/signatures into `site.facts` and drop the text. `systemPrompt.text` and `findPrompts()` text go through `redactSecrets` (imported from `../risk/rules`); token counts are taken from the original text. User content is kept only as a 12-hex SHA-1 (`facts.userContentSig`) to find duplicate inputs. Tested for TS and Python.

`SiteFacts`: `cacheConfigured, historyPassed, classifyTask, parsesJson, structuredOutputConfigured, difficultySignal, userContentSig, promptOrigin, detector, inputBasis, outputBasis`.

## 4. Recommendations v2

`recommend()` returns `CostRecommendation[]` = the old `Recommendation` fields plus `explanation: { problem, proposal, savingRange{low,high,unit,provenance:'estimated'}, assumptions[{label,value,basis}], qualityRisk{level,reason}, confidence{level,reason}, evaluationRequirement, suggestedDiff }`. `status` is always `'unvalidated'`; nothing here can produce a validated label. Source is never modified, only diffs are suggested. If the model's price is unverified, confidence drops one level and the reason says so.

| kind | emitted when | range |
|---|---|---|
| model-fit | priced model with `cheaperAlternative`, not an embedding, classification-style task or output <= 50 tokens | high = same tokens on the cheaper model; low = +20% input, +50% output |
| model-routing (new) | as above but NOT classification-style, output > 50, and the enclosing function mentions difficulty/complexity (`isComplex`, `difficulty`, `escalate` ...) | routed share 30% to 60%, 20% of routed calls escalated (paid twice); confidence `low`, risk `high` |
| prompt-caching | Anthropic/Google, static prompt >= 1024 tokens, caching not configured | hit rate 70% to 95%; write premium included. Example: claude-sonnet-4, 2,000-token prompt, 10,000 calls: 33.30 to 50.55 USD/month |
| batching | in a loop, not streaming, OpenAI/Anthropic/Google | 50% to 100% of the batch discount |
| prompt-bloat | >= 300-token prompt with >= 5% repeated sentences | 50% to 100% of repeated tokens |
| redundant | same-input / similar-prompt pairs | 50% to 100% of the dropped call |
| output-cap, context-trimming | as before | none (no saving claimed) |
| structured-output (new) | `JSON.parse`/`json.loads` in the call's function and no schema requested | none |

`withExplanation(rec, site?)` wraps recommendations made elsewhere (the optimiser route).

## 5. Usage import
`parseUsage(name, text, limits?)` returns `{ format, models, rows, provenance:'measured', skipped:{noModel,invalid}, warnings }`. Throws `UsageImportError(code, message)` for: empty, too-large (default 5 MB), too-many-rows (200,000), too-many-models (500), invalid-json, unrecognised-json, no-model-column, no-usable-rows. Negative/non-numeric counts skip the row and are reported (previously `Number()` silently turned them into 0 or NaN). Per-model objects are unchanged (`{model, requests, inputTokens, outputTokens}`).

## 6. Savings headline (`lib/savings.ts`)
```ts
headlineSavings(recs, ledger, experiments?: ValidatedSaving[]) => {
  proven, unvalidated,                         // legacy numbers, unchanged
  estimatedUnvalidated: { low, high, mid, siteCount, provenance: 'estimated' },
  validated: { monthlyUsd, entries: [{ siteId, recId, perCallSavingUsd, callsPerMonth, volumeBasis: 'assumed'|'user'|'measured'|'unknown', monthlyUsd }], includesAssumedVolume, label },
}
```
Validated = measured per-call saving x a stated volume, one best entry per site, with the volume's provenance (`callsSource`: default -> assumed, user -> user, usage -> measured). Ledger entries without an experiment record are reported with `volumeBasis: 'unknown'` and count as "assumed" in `includesAssumedVolume`. The label never says "verified" when a volume is assumed. Estimates exclude sites with validated savings, failed (`atrisk`) and validated (`proven`) recommendations; best-per-site keeps overlapping ideas from adding up. `Quality` mapping used: `proven` = validated, `atrisk` = failed. `siteQuality` ranks failed > validated > testing > inconclusive > unvalidated.

## 7. Optimiser
`optimisePrompt(text, llm, usage)` -> `{ original, rewrite, before, after, method, checklist, warning? }`. Redacts before anything is sent or returned. The prompt is sent inside `<repository>` tags (the notice `AnthropicLlm` appends names those tags); a `</repository>` inside the prompt is neutralised; the system message says it is data. Warnings: model failed/invalid JSON, AI rewrite not shorter, AI rewrite dropped instructions (rules rewrite used), or N instructions unmatched (AI rewrite kept, review needed). The checklist semantics are untouched. `completeJson` swallows errors, so the warning cannot say which error occurred.

## Tests (real results, Windows, Node 22)

```
npx vitest run tests/cost     -> Test Files 9 passed (9), Tests 187 passed (187)
npx vitest run                -> Test Files 13 passed (13), Tests 252 passed (252)   (includes tests/units.test.ts and tests/fixtures.test.ts)
npx eslint tests/cost server/engine/tokenwise lib/savings.ts server/cost.ts   -> clean
npx prettier --check (same paths)                                              -> clean
npx tsc --noEmit  -> one error, in a lead-owned file: server/engine/pipeline.ts(174,7)  (see below)
npm run pricing:check -> exit code 1 (10 entries unverified and older than 30 days), as designed
```
No network, no LLM, no real sleeps in the tests; the optimiser tests use a scripted `FakeLlm`.

## Needed from the lead

1. **`lib/types.ts`** (this makes the one tsc error go away): `Recommendation['kind']` add `'model-routing' | 'structured-output'`; add optional `explanation?: RecommendationExplanation` to `Recommendation` (shape in `tokenwise/types.ts`; move it to the contract if the UI will render it); add optional `facts?: SiteFacts` to `CallSite` (persisted by the existing `{...s}` spread; needed so recomputes keep working) and ideally `inputTokensSource` (today input tokens count as measured only when `outputTokensSource === 'usage'`). `server/cost.ts` has one documented `as unknown as Recommendation[]` cast to remove afterwards.
2. **`pipeline.ts`**: nothing to change for detection; `sites` already flow through unchanged. Do not re-add `argsText`.
3. **`routes.ts`**: `parseUsage` can now throw `UsageImportError` (map to HTTP 400 with its message) and returns `warnings`; `/pricing` should return `pricingReport()`; the health check can use `pricingStatus()` (`unverifiedCount`); the optimiser route should return `result.warning` and wrap the recommendation it creates with `withExplanation(rec, site)`; after an experiment, build `ValidatedSaving[]` (per-call saving = `baseline.costPerCall - candidate.costPerCall`, `callsPerMonth`, `callsSource` from the site) and pass it as the third argument of `headlineSavings`. The UI should show `pricingReport().warning` and the unverified badge, and use `validated.label`.
4. **`package.json`**: `typescript` is a devDependency and is now imported at runtime by `astdetect.ts`; move it to `dependencies` or production installs will fail.

## Limitations (honest)
- AST detection is syntax-only: no type information, so an LLM method aliased through a variable (`const create = client.chat.completions.create`) or wrapped in a helper that takes a client is not seen. `Promise.all([a(), b()])` is not treated as a loop.
- Python and other languages remain regex heuristics; the AST improvement is TS/JS only.
- `difficultySignal`, `classifyTask`, `historyPassed` and `parsesJson` are regexes over the call's arguments or enclosing function text. They are evidence for a recommendation, not proof. Model-routing in particular is low confidence by construction.
- Token counts use the existing `estimateTokens` heuristic, not a real tokenizer; user-content tokens (250) and output tokens (20 or 400) are assumptions. Claude 4.7+ tokenisers emit about 30% more tokens per the pricing page; this is not modelled.
- Prices: see the fetch table above; 10 entries unverified; long-context, fast mode, residency and tiered prices are not modelled.
- Savings ranges are estimates under stated assumptions, not forecasts. Nothing validates quality; that is the evaluation gate's job.
- The 15k trailing characters of the Google page were not read.

## Blockers
None blocking. Live verification of anything needing credentials (real provider calls, a real LLM for the optimiser) was not done.
