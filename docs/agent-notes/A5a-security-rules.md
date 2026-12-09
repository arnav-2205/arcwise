# A5a: security detection engine and redaction

Scope: `server/security/{engine,redact,ast,stableId}.ts`, `server/security/rules/**`, `server/engine/risk/**`,
`fixtures/security/**`, `tests/security/rules/**`. Audit findings addressed: S-6 (redaction), C-6 (review.ts failed
silently), C-8 for `review.ts` (now tested with a fake `Llm`).

## What exists

| File | Responsibility |
| --- | --- |
| `server/security/rules/mask.ts` | Lexical masker (JS/TS and Python). Produces `code` (comments blanked) and `skeleton` (comments and string contents blanked, `${}` and f-string `{}` expressions kept), same length and line breaks as the original, plus string tokens. |
| `server/security/ast.ts` | TypeScript-compiler AST helpers: `parseJs`, import/require/promisify binding tracking (`collectFacts`), `staticString` (constant folding incl. `const X = 'lit'`), `isModuleCall`, per-function request taint (`buildTaint`). Syntactic only, no type checker, no I/O. |
| `server/security/rules/types.ts` | `SecurityRule`, `FileView`, `Hit`, `toFinding`, `perFileRule`, Python call extraction (`pyCalls`, `kwarg`), Python taint helpers. |
| `server/security/rules/*.ts` | One module per rule (see table). `legacy.ts` holds the migrated LLM/reliability rules. `index.ts` is the registry `SECURITY_RULES`. |
| `server/security/engine.ts` | `runSecurityRules(ctx)`: builds views, runs every rule (a throwing rule becomes a finding, others continue), assigns ids, down-ranks tests/fixtures, dedupes, caps. |
| `server/security/stableId.ts` | `stableId(rule, file, anchor)`: `<rule>-<first 12 hex of sha256>`. |
| `server/security/redact.ts` | `maskSecret`, `findSecret(s)`, `redactSecrets`, `redactForLlm`, `redactDeep`, `isSensitiveName`. |
| `server/engine/risk/rules.ts` | Compatibility facade: re-exports `findSecret`, `redactSecrets`, `stableId`, `RuleContext`; `runRules` = `runSecurityRules`; `verifyFindings` (now compares evidence after secret masking). |
| `server/engine/risk/review.ts` | LLM review: `<repository>` wrapping, `UNTRUSTED_NOTICE` in the system prompt, `redactForLlm` on everything sent, warnings on failure. |
| `server/engine/risk/osv.ts` | Unchanged logic; findings additionally carry `ruleId: 'ARC-DEP-001'`, `kind: 'confirmed'`, `cwe`, `remediation`. |

## Semantics (enforced by tests)

* `kind: 'confirmed'`: the code evidence alone shows the dangerous pattern, whatever surrounds it. Examples: a
  provider-format credential literal, a PEM private key block, `rejectUnauthorized: false`, JWT algorithm `none`,
  `jwt.sign(x, 'literal')`, bcrypt cost below 10, `setTimeout('string', n)`, empty catch, `requests.get` without timeout.
* `kind: 'potential'`: the danger depends on data flow the engine cannot see (string-built SQL, `exec` of a variable,
  `fs.readFile` of a request-derived path, SSRF, deserialisation, `Math.random` near a token name, logging a variable
  named like a credential, generic key-name + high-entropy value). Rule of thumb used throughout: anything that needs
  "is the value attacker-controlled / sanitised elsewhere" is `potential`.
* Severity = impact if the finding is real. Confidence = how sure the match is. For data-flow rules confidence is
  `high` when a request-derived source is visible in the same function (or the same file for Python), otherwise `medium`
  or `low`.
* Findings in test files (`SourceFile.isTest`) and in paths containing `fixtures/`, `__fixtures__`, `__mocks__`, `mocks/`,
  `testdata/` are down-ranked one level (critical to high, high to medium, medium to low, low stays low) and get the
  note "Severity lowered one level because this file is a test or fixture." They are never dropped. (Before this change
  the secrets and SQL rules skipped test files entirely.) The legacy `empty-catch`, `http-no-timeout`,
  `floating-promise` rules still skip test files as before.
* Comments, string contents and Python docstrings never produce findings from the regex rules (masker). The AST rules
  ignore them naturally. A commented-out real key therefore produces no finding, but `redactSecrets`/`redactForLlm`
  work on raw text and still mask it.

## Rules

| Id | Slug | Languages | CWE | Kind | Notes |
| --- | --- | --- | --- | --- | --- |
| ARC-SEC-001 | `hardcoded-secret` | JS/TS, Py | 798 | confirmed (known format, PEM) / potential (generic) | Anthropic, OpenRouter `sk-or-v1-`, OpenAI, AWS AKIA/ASIA, GitHub (`ghp_`.. and `github_pat_`), Slack, Stripe live + whsec, Google; PEM with real body; generic name + entropy >= 3.5. Suppressed: placeholders, `x{4,}`, `${}`/`{{}}`/`<..>` templates, env lookups on the line, single-word / snake_case / CONSTANT_NAME values, URLs, low entropy. |
| ARC-SEC-002 | `sql-concat` | JS/TS, Py | 89 | potential | JS: AST template literals and `+` chains (tagged templates such as sql\`..\` exempt; substitutions that are constant strings exempt). Py: f-string, `%`, `.format`, `+` on string tokens. Lower-case SQL needs a second SQL cue so prose like "select an option from the list" is ignored. |
| ARC-SEC-003 | `command-injection` | JS/TS, Py | 78 | potential | JS: `child_process` exec/execSync (non-constant command), spawn/spawnSync/execFile/execFileSync with `shell` and non-constant input, or a non-constant program. Resolved through import/require/namespace/promisify alias, so `regex.exec()` is not matched. Py: `os.system/popen`, `subprocess.*` with `shell=True`, `getoutput`, `asyncio.create_subprocess_shell` with a non-literal. |
| ARC-SEC-004 | `dynamic-code-eval` | JS/TS, Py | 95 | potential (eval/Function/vm/Py eval,exec) / confirmed (`setTimeout`/`setInterval` with a string) | Constant arguments are not reported. `ast.literal_eval` and `def eval` are not matched. |
| ARC-SEC-005 | `insecure-deserialization` | Py | 502 | potential | pickle/cPickle/dill/cloudpickle/joblib load, marshal, shelve.open, `yaml.load` without a Safe/Base loader, `yaml.unsafe_load/full_load`. |
| ARC-SEC-006 | `insecure-randomness` | JS/TS, Py | 338 | potential | `Math.random()` / `random.*` only when the assignment target, property name or returning function names a credential (token, secret, password, session id, nonce, api key, csrf, otp, salt ...). Names with count/limit/delay/ms/ttl etc. are excluded. |
| ARC-SEC-007 | `weak-authentication` | JS/TS, Py | per finding | confirmed except MD5/SHA-1 over a password-like value and `jwt.decode` | JWT `none`, `ignoreExpiration: true`, `verify_signature: False`, hard-coded JWT secret, bcrypt cost < 10, `secure:false`/`httpOnly:false` in a session/cookie context, CORS `*` + credentials, `rejectUnauthorized:false`, `NODE_TLS_REJECT_UNAUTHORIZED=0`, Py `verify=False`, `ssl.CERT_NONE`, `_create_unverified_context`, `check_hostname = False`, `SESSION_COOKIE_SECURE = False`. |
| ARC-SEC-008 | `unsafe-file-operation` | JS/TS, Py | 22 | potential | Request-derived path into fs read/write/stream/unlink/readdir/rm/rename, `res.sendFile/download` (not with a `root` option), Py `open/send_file/FileResponse/os.remove/shutil.*`; `extractall` without `members=`/`filter=`; `extractAllTo`. Skipped when the path goes through `basename`/`secure_filename` or a containment check (`startsWith`, `path.relative`, `realpath`, `commonpath`, `is_relative_to` ...) is visible nearby. |
| ARC-SEC-009 | `xss-sink` | JS/TS, Py | 79 | potential | `dangerouslySetInnerHTML`, `innerHTML/outerHTML =`, `insertAdjacentHTML`, `document.write`, `v-html` (in strings), Py `Markup()`/`mark_safe()` with a non-literal, Jinja `\|safe` inside Python strings. Constant values and values passed through sanitize/DOMPurify/escape are skipped. |
| ARC-SEC-010 | `sensitive-data-logging` | JS/TS, Py | 532 | potential | console/logger/log/pino/winston calls, Py `print`/`logging`/`logger`. Reports identifiers/properties whose NAME is a credential (`isSensitiveName`). Not reported: text inside string literals, `.length`, `typeof`, `!!x`, values passed through mask/redact/hash helpers, LLM token accounting (`maxTokens`, `inputTokens`, `tokenCount`). |
| ARC-SEC-011 | `ssrf` | JS/TS, Py | 918 | potential | fetch/axios/got/undici/http(s)/requests/httpx/urlopen/session.get with a request-derived URL. Skipped when scheme and host are a fixed prefix, or an allow-list/SSRF-guard keyword is visible in the function (JS) or the 40 preceding lines (Py). |
| ARC-LLM-001 | `llm-no-max-tokens` | any | 770 | confirmed (potential if call args contain a spread) | Migrated, same trigger. |
| ARC-LLM-002 | `llm-unvalidated-json` | any | 20 | potential | Migrated, same trigger. |
| ARC-LLM-003 | `llm-no-error-handling` | any | 755 | potential | Migrated, same trigger. |
| ARC-REL-001 | `empty-catch` | JS/TS, Py | 390 | confirmed | Migrated. Now ignores matches inside comments/strings. |
| ARC-REL-002 | `floating-promise` | JS/TS | 252 | potential | Migrated. Two additional exclusions (see below). |
| ARC-REL-003 | `http-no-timeout` | Py | 400 | confirmed | Migrated. |
| ARC-REL-004 | `untested-central` | any | none | potential | Migrated. |
| ARC-LLM-100 | `llm-review` | n/a | n/a | potential | Emitted by `review.ts`, not a registry rule. |
| ARC-DEP-001 | `vulnerable-dependency` | n/a | 1104 | confirmed | Emitted by `osv.ts`. |

Behaviour changes in migrated rules (all reduce false positives, no existing fixture expectation changed):
`floating-promise` no longer fires on interface/abstract method signatures with a return type (`readText(): Promise<string>;`)
or on array elements inside `Promise.all([`; found by running the engine over this repository (it flagged
`server/engine/source.ts`, `detect.ts`, `pipeline.ts`). Empty-catch/http-no-timeout/floating-promise ignore comments.

## Finding fields

`runSecurityRules` returns `Finding` objects with: `id` (= `stableId(ruleId, file, evidence)`), `rule` (slug), `ruleId`,
`kind`, `title`, `severity`, `confidence`, `category`, `source: 'rule'`, `file`, `lines`, `evidence` (secrets masked),
`why`, `remediation`, `cwe`, and optionally `fix`/`note`.

* Stability: the id hashes rule id + file + whitespace-normalised evidence, never the line. Verified: inserting lines
  above a finding keeps its id. Two identical evidence lines in one file get an occurrence suffix (`\0n`) in the hash
  so neither location is lost; the id of the first one is unchanged.
* Caps: at most `MAX_PER_RULE_PER_FILE = 10` findings per rule per file and `MAX_PER_RULE = 300` per rule overall.
* Ids changed format: old `hardcoded-secret-k3j2h1` (djb2), new `ARC-SEC-001-<12 hex>`. Existing user feedback keyed
  by old ids will not match. (The pipeline stores `feedback` by finding id.)

## Redaction API (`server/security/redact.ts`)

```ts
redactSecrets('x = "sk-ant-..."')   // keeps first/last 4 chars of long secrets: sk-a••••••••••••••••wxyz (UI, snapshots)
redactForLlm(text)                  // "[REDACTED Anthropic API key]", "[REDACTED PRIVATE KEY]", "postgres://[REDACTED]:[REDACTED]@host"
redactDeep({ password: 'x', note: 'key sk-..' }) // { password: '[REDACTED]', note: 'key [REDACTED ...]' }
findSecret(line) / findSecrets(line) // detection used by ARC-SEC-001
isSensitiveName('apiKey')           // true; 'maxTokens' false
```

`redactForLlm` covers: provider keys (above), generic key-name values, PEM private key blocks (also truncated blocks
without END line, line count preserved so cited line numbers stay valid), connection-string passwords, `Bearer`/`Basic`
credentials, JWTs, `NAME_KEY=value` env-style lines. `redactDeep` also handles cycles, Errors, Maps/Sets, typed arrays
and replaces string values under credential-named keys.

Bugs found by the property test in the pre-existing detection (now fixed): a secret whose value started with the letter
`x` was treated as a placeholder (`^x+`), and a Bearer token made only of letters was dropped by the word-list heuristic.

## review.ts (C-6, C-8)

* `reviewFiles(opts)` returns `{ findings, warnings, reviewed, failed }`. `llmReview(opts)` keeps the old signature
  (`Promise<Finding[]>`) and pushes warnings into the optional `opts.warnings` array. The lead should call
  `reviewFiles` (or pass `warnings`) in `pipeline.ts` and append the warnings to `a.warnings`; otherwise a failing
  model is still invisible to the user. This is a pipeline change I could not make.
* System prompt = task + `UNTRUSTED_NOTICE` (imported from `llm.ts`; `AnthropicLlm.complete` also appends it, so the
  notice appears twice with the real client, harmless). User message = `File/Imported by/Imports` header + numbered
  source inside `<repository>...</repository>`; everything passes `redactForLlm`, including file names.
* LLM findings: `rule: 'llm-review'`, `ruleId: 'ARC-LLM-100'`, `kind: 'potential'`. Their quotes come from redacted text;
  if a quote contains a redaction tag, `verifyFindings` drops it (honest, not hidden).
* `verifyFindings` now accepts evidence that matches the raw lines OR the secret-masked lines.

## Tests and results

Commands (all from the repo root, worktree has `node_modules` junctioned):

```
npx vitest run tests/security      # my tests
npx vitest run                     # whole suite
npx tsc --noEmit
npx eslint server/security server/engine/risk tests/security
npx prettier --check server/security server/engine/risk tests/security
```

Real results on the final tree: `tests/security`: 6 files, 208 tests, all pass. Whole suite: 9 files, 273 tests, all
pass (includes the untouched `tests/units.test.ts` 26 and `tests/fixtures.test.ts` 24 and the lead's `tests/foundation`
15). `tsc --noEmit`: exit 0. `eslint`: exit 0. `prettier --check`: clean.

Test files:

* `fixtures.test.ts`: parametrised walk over `fixtures/security/<slug>/{positive,negative}/` with `expected.json`
  (ruleId, line, kind, severity per finding). Positive files must produce exactly the listed findings, negative files
  none of that rule, and no unlisted finding of that rule may appear. Adding a case = adding a file (+ expected entry).
* `redact.test.ts`: seeded (mulberry32) property test: 200 generated secrets x 5 embedding contexts per format for
  14 formats (Anthropic, OpenRouter, OpenAI x2, AWS, GitHub classic + fine-grained, Slack, Stripe, Google, JWT, Bearer,
  generic, PEM, connection string), asserting nothing of the secret survives `redactForLlm` or `redactSecrets`;
  line-count preservation, idempotence, no damage to placeholders/env lookups, `redactDeep`, `isSensitiveName`.
* `engine.test.ts`: finding shape, id stability across line shifts/whitespace, test/fixture down-ranking with note,
  flood caps, kind semantics, prompt-injection comments do not change results, comments/strings produce nothing, a
  throwing rule does not stop the others, `verifyFindings` with masked evidence, masker properties.
* `taint.test.ts`: Python taint chains, per-function JS taint scoping, bounded work with 4000 tainted names.
* `review.test.ts`: fake `Llm`: requests contain the untrusted notice and `<repository>` tags, contain none of: key,
  connection-string password, JWT, PEM body; line numbering preserved; failures produce warnings; ranking/limit;
  pipeline integration (every rule finding of the helpdesk fixture has `ruleId`, `kind`, `remediation`).

Fixture counts (files; findings in parentheses where a file has several):

| Rule | Slug | Positive files | Negative files |
| --- | --- | --- | --- |
| ARC-SEC-001 | hardcoded-secret | 5 | 5 |
| ARC-SEC-002 | sql-concat | 5 | 6 |
| ARC-SEC-003 | command-injection | 5 | 6 |
| ARC-SEC-004 | dynamic-code-eval | 6 (incl. prompt-injection) | 5 |
| ARC-SEC-005 | insecure-deserialization | 4 | 3 |
| ARC-SEC-006 | insecure-randomness | 4 | 4 |
| ARC-SEC-007 | weak-authentication | 12 (13 findings) | 7 |
| ARC-SEC-008 | unsafe-file-operation | 4 | 5 |
| ARC-SEC-009 | xss-sink | 5 | 5 |
| ARC-SEC-010 | sensitive-data-logging | 5 | 4 |
| ARC-SEC-011 | ssrf | 3 | 3 |
| ARC-REL-001 | empty-catch | 3 | 3 |
| ARC-REL-002 | floating-promise | 2 | 3 |
| ARC-REL-003 | http-no-timeout | 2 | 2 |
| ARC-LLM-001/002/003, ARC-REL-004 | n/a | covered only by the existing `tests/fixtures.test.ts` suites (they need detected call sites / import graph) | |

Fixture text is hand-written and synthetic; key-shaped literals in `fixtures/security` are random strings, not real
credentials. The property-test keys are assembled at runtime. Expected line numbers in `expected.json` were derived
from the fixture text (first line containing the offending token), not copied from engine output.

### Smoke run on this repository (not a false-positive rate)

Engine over `server/ lib/ components/ app/` (82 files, about 1 s): 0 findings from ARC-SEC rules; 31 from the
reliability rules (7 `empty-catch`, 3 `floating-promise`, 21 `untested-central`). Over the three existing fixtures (27 files):
`hardcoded-secret` x1, `sql-concat` x2 (`ticketRepo.ts:10` and `fastapi-support/app/db.py:8`, both genuine string-built SQL),
`empty-catch` x2, `http-no-timeout` x1, `floating-promise` x1, `untested-central` x4. These counts describe what was
flagged, not precision: no ground-truth labelling was done, so no false-positive or false-negative rate is claimed.
A synthetic hostile input (about 1.8 MB across 4 files, deeply nested parentheses, 12,000 sinks per file) analysed in
about 0.7 s and was capped at 10 findings per rule per file.

## Limitations (honest list)

* Pattern/AST heuristics, not data-flow analysis. Taint is name based: JS per enclosing function, Python per file.
  It sees `req.query`, `request.args` and friends, destructuring and reassignment, but not function parameters of
  route handlers (FastAPI/Express typed params), helper functions, class fields, or aliasing through objects.
* Sanitiser detection is a keyword heuristic (`startsWith`, `basename`, `secure_filename`, `DOMPurify`, allow-list words).
  A look-alike keyword suppresses a finding (false negative); a bespoke sanitiser is not recognised (false positive).
* Only `.ts/.tsx/.js/.jsx/.mjs/.cjs/.py` are analysed (whatever `source.ts` loads). Jinja/Vue/HTML templates, `.env`, YAML,
  JSON are not scanned, so Jinja `|safe` in `.html` and secrets in `.env` are invisible. `v-html` and Jinja `|safe` are only
  found inside JS/Python strings.
* No tree-sitter: Python is handled lexically (masker + bracket matching). Unusual syntax (nested f-string quotes of
  3.12, line continuations with backslash) can confuse it. Unterminated strings end at end of line.
* JS files over 600,000 characters skip the AST rules (regex rules still run); finding caps bound the output.
* Generic secrets: values made only of letters, snake_case words or CONSTANT_NAMES are ignored on purpose, so an
  all-letter secret behind a generic name is missed (known-format keys are still caught). Redaction of generic values uses
  the same filter; known formats, JWT, PEM, Bearer and connection strings do not.
* `jwt.decode` (potential, low confidence) fires for every use of `jsonwebtoken`'s decode, including benign claim reads.
* `secure:false`/`httpOnly:false` is `confirmed` because the configuration is explicit, but it is often a deliberate
  development setting.
* Aliased imports of `child_process`/`fs` are resolved (named, namespace, default, require, promisify). Dynamic
  `require(name)`, re-exports through another module and `execa`/`shelljs` are not.
* ARC-LLM rules depend on `detectCallSites`; they are unchanged and were not re-tested beyond the existing fixture suites.
* Rule ids ARC-LLM-100 and ARC-DEP-001 are emitted outside the registry and are not in `SECURITY_RULES`.

## For the lead (integration)

1. `pipeline.ts`: switch `llmReview(...)` to `reviewFiles(...)` (or pass `warnings: a.warnings`) so model failures show up
   as warnings (C-6). `runRules` is still exported from `server/engine/risk/rules.ts`, so nothing else must change.
2. S-6: `CallSite.argsText` and `PromptInfo.text` are not redacted by anything I own. Call `redactDeep`/`redactForLlm` on
   them in the pipeline before persistence. `redactSecrets` is still used for source snapshots and now also masks PEM
   blocks, JWTs, Bearer tokens and connection-string passwords.
3. `.prettierignore` does not list `fixtures`; `prettier --check .` will flag `fixtures/security/**` (deliberately
   odd code; the pre-existing fixtures are also not prettier-formatted). ESLint already ignores `fixtures`. Suggest adding
   `fixtures` to `.prettierignore`.
4. `typescript` is now needed at RUNTIME (`server/security/ast.ts` imports the compiler API). In `package.json` it is
   under `devDependencies` (line 70). A production install that omits dev dependencies would crash on import. Please move
   `typescript` to `dependencies` (I may not edit `package.json`). `tsx` has the same placement but is already needed by
   the `start` script.
5. `lib/types.ts` already has everything I need (`ruleId`, `kind`, `remediation`, `cwe`). No contract changes required.

## Blockers

None. No packages were installed. No network, LLM or Postgres access was used or needed. Nothing was run against real
GitHub repositories.
