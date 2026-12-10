# Case studies: Arcwise on real open-source AI repositories

Run on 2026-12-10 by the QA workstream (A8). Everything below was produced by the command shown and then checked by opening the
cited source lines in the cloned repositories. Nothing here is a measured saving.

**Read this first**

- **No model and no provider was called.** The pipeline ran with no LLM (no AI explanations, no AI review) and no network
  (the OSV dependency lookup was skipped). No replay or quality check ran, so **no recommendation was validated**. Every money
  figure on this page is an **ESTIMATE**.
- Monthly cost lines use Arcwise's **ASSUMED volume of 10,000 calls per month per call site** (the default; nobody supplied real
  volumes) and token counts that are guesses where the code does not fix them (250 input tokens per chat call, 300 per embedding
  call, output from `max_tokens` or a task-based guess). They are not anyone's real bill.
- Precision notes are from reading the code behind the findings listed here. They are **not** a measured false-positive rate:
  only a sample was read, and there is no labelled ground truth.

## How it was run

```
git clone --depth 1 https://github.com/<owner>/<repo>.git <dir>
npx tsx scripts/bench/e2e.ts <dir> [<dir> ...] --dump <out>      # embedded mode, no LLM, offline; writes the findings/call sites JSON
```

The repositories were picked because they contain real LLM SDK call sites (checked with `grep` for `chat.completions.create`,
`messages.create|stream`, `responses.create`, `embeddings.create` before running). Machine: AMD Ryzen 7 8845HS, 31.3 GB, Windows 11,
Node v22.18.0. "Code files" is what the analysis loaded (tests included); "modules" are the non-test files on the map.

| Repository | Commit (date) | Code files / modules | Findings | Call sites | Recommendations | Wall time |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| [anthropics/claude-quickstarts](https://github.com/anthropics/claude-quickstarts) | `e8af19b` (2026-12-09) | 431 / 359 | 72 | 10 | 7 | 18.6 s |
| [mckaywrigley/chatbot-ui](https://github.com/mckaywrigley/chatbot-ui) | `81328b6` (2024-06-22) | 262 / 259 | 83 | 15 | 13 | 9.7 s |
| [Pythagora-io/gpt-pilot](https://github.com/Pythagora-io/gpt-pilot) | `9b763fd` (2026-06-12) | 337 / 293 | 15 | 7 | 3 | 8.5 s |
| [simonw/llm](https://github.com/simonw/llm) | `9badf01` (2026-12-04) | 61 / 21 | 40 | 10 | 13 | 4.5 s |
| [openai/openai-assistants-quickstart](https://github.com/openai/openai-assistants-quickstart) | `06fc2d4` (2024-05-30) | 20 / 20 | 8 | 0 | 0 | 0.9 s |

Full commits: claude-quickstarts `e8af19b80b483eb805b54e1559a3498a32006535`, chatbot-ui `81328b61d2a4ab597a7a057be70e785cf756d9f8`,
gpt-pilot `9b763fdaf0020c7d8abacc7b58b2b09e57494623`, llm `9badf01f54699470a9bade3d2ea97869e0b38aab`, assistants-quickstart
`06fc2d444a5d41b574082080f4c7b2e48156b84f`.

---

## 1. anthropics/claude-quickstarts

**Findings (72):** ARC-REL-001 empty catch 28, ARC-REL-002 floating promise 11, ARC-REL-004 untested central file 10,
ARC-SEC-010 sensitive name in a log call 7, ARC-LLM-001 no output limit 6, ARC-LLM-003 no error handling 6, ARC-SEC-003 command
execution 3, ARC-SEC-009 XSS sink 1.

Concrete findings (each line opened and checked):

| Rule | Where | Evidence (from the source) | Assessment |
| --- | --- | --- | --- |
| ARC-SEC-003 (high, potential) | `computer-use-demo/computer_use_demo/tools/bash.py:27` | `self._process = await asyncio.create_subprocess_shell(` | Correct detection; by design (it is the agent's bash tool). Useful as an inventory item, not a bug. |
| ARC-LLM-003 (medium, potential) | `browser-use-demo/browser_use_demo/tools/browser.py:948` | `response = await client.messages.create(` | **False positive.** The call sits inside the `try:` opened at line 920, whose `except Exception:` is at line 1024. |
| ARC-LLM-001 (medium, "confirmed") | `browser-use-demo/browser_use_demo/loop.py:140` | `response = client.messages.create(**api_kwargs)` | **False positive.** `api_kwargs` sets `"max_tokens": max_tokens` (line 128). |
| ARC-LLM-001 + call site | `agents/agent.py:53` | `message_params: Additional parameters for client.messages.create().` | **False positive.** This is a docstring, not a call. Same at line 78. |
| ARC-REL-001 (low, confirmed) | `browser-use-demo/browser_use_demo/tools/browser.py:1024` | `except Exception:` / `pass  # Failed to use AI for find, falling back to simple search` | Correct detection; the comment shows it is intentional. |

**Call sites (10), all Anthropic Messages API:** `browser-use-demo/browser_use_demo/tools/browser.py:948` (model `claude-sonnet-5-5`,
literal), and nine with a model chosen at run time: `agents/agent.py:53`, `:78` (both docstrings, see above), `:113`;
`browser-use-demo/browser_use_demo/loop.py:137`, `:140`; `computer-use-best-practices/dev_ui/localization_demo/server.py:128`;
`customer-support-agent/app/api/chat/route.ts:228`; `financial-data-analyst/app/api/finance/route.ts:209`;
`managed-agents/knowledge-wiki/utilities.py:2021`. So 8 of the 10 are real call sites.

**Estimated monthly cost (ESTIMATED, assumed 10,000 calls/month):** one line can be priced:
`browser.py:948`, `claude-sonnet-5-5` at the registry price of $2 / $10 per million input / output tokens (marked verified against
the provider page in the registry), 250 input tokens (assumed) and 400 output tokens (guessed; the code caps at 800):
**about $45 per month at the assumed volume**. The other nine have no resolvable model, so Arcwise shows no cost for them.

**Recommendations (7, all ESTIMATED, none validated, no saving figure):** six "set an output limit" (four of them are on the false
positives above: `agent.py` docstrings and `loop.py` where `max_tokens` is set) and one "ask for schema-constrained JSON" on
`customer-support-agent/app/api/chat/route.ts`.

## 2. mckaywrigley/chatbot-ui

**Findings (83):** ARC-REL-004 52, ARC-REL-002 19, ARC-LLM-001 11, ARC-LLM-002 1.

| Rule | Where | Evidence | Assessment |
| --- | --- | --- | --- |
| ARC-LLM-002 (high, potential) | `app/api/chat/tools/route.ts:85` | `const parsedArgs = JSON.parse(argumentsString)` | Correct: tool-call arguments from the model are parsed with no shape check or `try`. |
| ARC-LLM-001 (medium, "confirmed") | `app/api/chat/tools/route.ts:62` | `const firstResponse = await openai.chat.completions.create({` | Correct: the call passes `model`, `messages`, `tools` and no `max_tokens`. |
| ARC-LLM-001 (medium, "confirmed") | `app/api/chat/anthropic/route.ts:63` | `const response = await anthropic.messages.create({` | **False positive.** Line 68 sets `max_tokens: CHAT_SETTING_LIMITS[chatSettings.model].MAX_TOKEN_OUTPUT_LENGTH`; the rule fires because the value is not a literal number. Same pattern in `groq/route.ts:26`. |
| ARC-LLM-001 (medium, "confirmed") | `app/api/chat/openai/route.ts:27` | `const response = await openai.chat.completions.create({` | Partly right: `max_tokens` is `4096` for two models and `null` (no limit) for every other model. |
| ARC-LLM-001 + call site | `lib/models/fetch-models.ts:84` | `const response = await fetch("https://openrouter.ai/api/v1/models")` | **False positive.** A GET of the model list, not a completion call. |

**Call sites (15):** OpenAI embeddings `text-embedding-3-small` (literal) at `app/api/retrieval/process/docx/route.ts:65`,
`app/api/retrieval/process/route.ts:118`, `app/api/retrieval/retrieve/route.ts:52`; OpenAI chat `gpt-4-1106-preview` (literal) at
`app/api/command/route.ts:23`; dynamic-model chat calls at `app/api/chat/{anthropic,azure,custom,groq,mistral,openai,openrouter,perplexity}/route.ts`
and `app/api/chat/tools/route.ts:62` and `:201`; and the false positive `lib/models/fetch-models.ts:84`.

**Estimated monthly cost (ESTIMATED, assumed 10,000 calls/month):** each embedding site at 300 tokens (assumed) and $0.02 per
million tokens is **about $0.06 per month**; that price is marked **unverified** in the registry. `gpt-4-1106-preview` has no price
in the registry, so no figure. The dynamic-model sites have no figure.

**Recommendations (13, ESTIMATED, none validated, no saving figure):** 11 "set an output limit" (two of them on the anthropic/groq
false positives, one on the `fetch-models.ts` false positive) and 2 "schema-constrained JSON" on `tools/route.ts`.

## 3. Pythagora-io/gpt-pilot

**Findings (15):** ARC-LLM-001 3, ARC-LLM-003 3, ARC-REL-004 3, ARC-SEC-009 2, ARC-REL-002 2, ARC-SEC-003 1, ARC-REL-001 1.

| Rule | Where | Evidence | Assessment |
| --- | --- | --- | --- |
| ARC-LLM-001 (medium, "confirmed") | `core/llm/openai_client.py:51` | `stream = await self.client.chat.completions.create(**completion_kwargs)` | Correct as far as this file shows: `completion_kwargs` (line 39) sets no `max_tokens`. |
| ARC-LLM-001 (medium, "confirmed") | `core/llm/anthropic_client.py:93` | `async with self.client.messages.stream(**completion_kwargs) as stream:` | **False positive.** `completion_kwargs` sets `"max_tokens": MAX_TOKENS` (line 74). Labelled "confirmed" although the arguments are a `**` spread. |
| ARC-SEC-003 (high, potential) | `core/proc/process_manager.py:48` | `_process = await asyncio.create_subprocess_shell(` | Correct detection; running shell commands is the product's purpose. |
| ARC-SEC-009 (high, potential) | `core/templates/tree/vite_react/client/src/components/ui/chart.tsx:82` | `dangerouslySetInnerHTML={{` | Low risk: builds CSS from the component's own theme config (a common UI-kit chart component). |

**Call sites (7):** `core/llm/openai_client.py:51` (OpenAI), `core/llm/groq_client.py:46` (Groq), `core/llm/anthropic_client.py:93`
(Anthropic, streaming), and four in project templates: `core/templates/tree/node_express_mongoose/services/llm.js:26` (OpenAI) and
`:44` (Anthropic), `core/templates/tree/vite_react/server/services/llmService.js:26` and `:44`. All models are chosen at run time,
so **no cost line can be estimated**. The template sites are flagged "In a loop"; the loop is a retry loop (`for (let i = 0; i < MAX_RETRIES; i++)`),
not a per-item loop, so that flag overstates the volume risk.

**Recommendations (3, ESTIMATED, none validated):** "set an output limit" on the three `core/llm` clients (one is the Anthropic false positive).

## 4. simonw/llm

**Findings (40):** ARC-SEC-002 SQL built from strings 10, ARC-LLM-003 10, ARC-LLM-001 9, ARC-REL-001 6, ARC-LLM-002 2,
ARC-SEC-001 hard-coded secret 2, ARC-SEC-004 `exec` 1.

| Rule | Where | Evidence | Assessment |
| --- | --- | --- | --- |
| ARC-SEC-002 (high, potential) | `llm/logs.py:367` | `f"select id, content from fragments where id in ({placeholders})",` | **False positive.** `placeholders` is `",".join("?" * len(ids))` (line 363); the values are bound parameters. |
| ARC-SEC-001 (high, confirmed) | `tests/test_openai_key_leaks.py:16` | `STORED_OPENAI_KEY = "sk-stored-openai-key-must-not-leak"` (shown masked by Arcwise) | **False positive** for a real leak: a deliberately fake key in a test that checks keys are not leaked. |
| ARC-SEC-004 (high, potential) | `llm/cli.py:4477` | `exec(code_or_path, namespace)  # noqa: S102` | Correct detection; intentional (the author suppressed the linter on the line). |
| ARC-LLM-001 (medium, "confirmed") | `llm/default_plugins/openai_models.py:1720` | `completion = client.chat.completions.create(` | Uncertain: the call passes `**kwargs`, built from user options that can include `max_tokens`. "Confirmed" overstates it. |
| ARC-LLM-002 (high, potential) | `llm/default_plugins/openai_models.py:2933` | `args = json.loads(item.arguments) if item.arguments else {}` | Correct: model-produced tool arguments parsed without a shape check. |

**Call sites (10)** in `llm/default_plugins/openai_models.py`: embeddings at `:538`, chat completions at `:1720`, `:1773`, `:1839`,
`:1890`, Responses API at `:2837`, `:2962`, `:3088`, `:3215`, and `:2358`, which is a docstring
(`"""Build the keyword arguments for client.responses.create()."""`), a **false positive**. All ten are attributed to the provider
**"OpenRouter"**; they use the OpenAI client. The file mentions `openrouter.ai` in a help text (line 994), which is the likely cause.
Models are dynamic, so **no cost line**.

**Recommendations (13, ESTIMATED, none validated, no saving figure):** 9 output-limit and 4 structured-output.

## 5. openai/openai-assistants-quickstart (a miss)

Arcwise found **0 call sites**, but the app calls the model through the Assistants API:
`app/api/assistants/threads/[threadId]/messages/route.ts:15` `const stream = openai.beta.threads.runs.stream(threadId, {` and
`app/api/assistants/threads/[threadId]/actions/route.ts:7` (`runs.submitToolOutputsStream`). The detector does not model the
Assistants API (it deliberately skips `threads.*.create`), so this app's AI spend is invisible to Arcwise. 8 findings
(ARC-REL-002 5, ARC-REL-004 3) were reported; none is about AI use.

---

## Precision notes (from the sample read above; not a rate)

Patterns seen more than once:

1. **ARC-LLM-001 "no output limit" fires when a limit exists but is not a literal number** (a lookup, a variable, or a `**kwargs`
   dict that sets it): chatbot-ui anthropic/groq routes, claude-quickstarts `loop.py`, gpt-pilot `anthropic_client.py`,
   knowledge-wiki `utilities.py:2021` (`max_tokens=max_tokens`). These are labelled **confirmed**, which is wrong for them.
2. **ARC-LLM-003 "no error handling" can miss an enclosing `try`** several lines up (claude-quickstarts `browser.py:948`, inside
   the `try:` at line 920).
3. **Python call-site detection matches text in docstrings** (claude-quickstarts `agents/agent.py:53`, `:78`; simonw/llm
   `openai_models.py:2358`), producing phantom call sites, findings and recommendations.
4. **Provider attribution** can be pulled to "OpenRouter" by a URL mentioned anywhere in the file (simonw/llm).
5. **A `fetch` to an AI provider's non-completion endpoint** (OpenRouter's model list) is treated as an LLM call.
6. **Miss:** OpenAI Assistants API usage (`beta.threads.runs.*`) is not detected.
7. Security rules mostly pointed at real constructs; several are intentional by design in these projects (agent shell tools,
   `exec` in a plugin loader). ARC-SEC-002 flagged a parameterised `IN (?,?,...)` placeholder list, and ARC-SEC-001 flagged a test's
   fake key.

The ARC-REL-004 ("used by N files and no test covers it") and ARC-REL-002 findings were not checked individually.

## What this does and does not show

- It shows the pipeline runs end to end on real AI codebases in seconds and finds real call sites and real issues
  (for example the unchecked `JSON.parse` of model tool arguments in chatbot-ui and llm).
- It does **not** show any saving. Most call sites choose their model at run time, so Arcwise cannot price them at all; the two
  priced lines ($45 and $0.06 per month) rest on an assumed volume and guessed token counts. **No recommendation was validated**,
  because no provider call was made; none should be described as a verified or proven saving.
