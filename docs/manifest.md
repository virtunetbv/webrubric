# The manifest

The manifest is the benchmark contract: what is measured, at which viewports, under which
budgets, and what "prepared state" means for the application under test. It lives in the
benchmark root, is read-only, and is **data only** — no commands, no absolute paths, no external
paths, and no runtime target location.

The published contract is [`schema/manifest.v1.schema.json`](../schema/manifest.v1.schema.json).
That file is **generated** from the Zod schema in `src/manifest/schema.ts`, which is the single
source of truth; `npm run check:schema` fails if the two drift, and a test asserts byte equality.

## What is deliberately absent

`baseUrl` is not a manifest field. The runtime target is the CLI locator `--base-url`, so
baseline and candidate can run at different operator-started URLs under one manifest and one
`manifestHash`. The host and path are never hashed, never persisted, and never compared.

Every fractional quantity is declared as a per-mille integer — `weightMilli: 300` is 0.30,
`toleranceMilli: 500` is 0.5, `dprMilli: 1000` is 1.0. This keeps RFC 8785 canonicalization total
over the manifest without floating-point edge cases, and costs nothing: every value the rubric
needs is exactly representable.

## Shape

```
manifestVersion   "1"
appId             stable application identifier
rubric            { id, version }              resolves to a rubric shipped by the tool
dataClass         "disposable"                 required; any other value is an error
target
  readinessPath   bounded path, e.g. "/healthz"
  expectStatus    integer
  timeoutMs, pollMs
  preparedState                                required
    expectedDigest  "sha256:<hex>"
    probe           { method: "GET", path: bounded path, pointers: [RFC 6901, …] }
environment
  containerImage  full ref including @sha256 digest
  locale, timezoneId, colorScheme, reducedMotion, forcedColors
  viewports       [{ name, width, height, dprMilli }]   non-empty, unique names
  fixedClock      ISO instant | null
auth              { mode: "none" | "form" | "storageState",
                    stateEffect: "none",       required when mode ≠ "none"
                    secretRefs: [{ envVar, sensitivity }], steps: [...] }
journeys          [{ id, tier: "gate" | "scored" | "holdout", weightMilli, viewports,
                     stateEffect: "none" | "may-mutate",   required on every executable tier
                     steps, assertions, checkpoints }]
budgets           [{ viewport, metric, budget, toleranceMilli }]
applicability     [{ dimension, applicable, reason }]     ≥ 1 applicable
runUnits          { required: odd integer ≥ 1 }
```

## Journeys are declarative

An executable journey format would let the thing being measured change how it is measured.

Every step, assertion, locator, and auth mode is a **discriminated union**: each kind requires
exactly the operands that make it interpretable and forbids every irrelevant one. A manifest that
cannot be interpreted deterministically does not get a `manifestHash`.

### Locators — semantic only

CSS and XPath are schema-rejected. A CSS-selector journey scores class names and DOM shape, which
is pure implementation detail, and makes an honest refactor look like a regression.

| `strategy` | Required operands |
|---|---|
| `role` | `role`, `name` — a role without an accessible name is not a semantic locator |
| `label` | `text` |
| `placeholder` | `text` |
| `text` | `text` |
| `testId` | `testId` |

The role-only fields exist on the `role` variant alone; supplying `name` to a `label` locator is
a schema error, not a silently ignored field.

### Journey steps

Twelve kinds. Journey input values are **literal only** — a journey may not reference a secret,
because there is no journey-secret declaration surface and such a reference would resolve against
an unchecked operator environment variable.

| `kind` | Required operands |
|---|---|
| `goto` | `path` |
| `click`, `check`, `scrollTo` | `locator` |
| `fill`, `select` | `locator`, `value` (literal) |
| `press` | `locator`, `key` |
| `waitForUrl` | `path` |
| `waitForSelector` | `locator`, `timeoutMs` |
| `waitForResponseIdle` | `idleMs`, `timeoutMs` |
| `reload` | none |
| `snapshot` | `checkpointId` |

**`press.key`** is a key or chord drawn from the vocabulary **pinned Playwright 1.62.1 can
actually resolve**. Playwright looks every token up in its US keyboard layout and throws
`Unknown key: "<token>"` for anything absent, so a manifest naming an unsupported token would be
valid at S1 and fail only at S2 execution.

The accepted set is a static, audited copy in `src/manifest/keys.ts`, derived by replicating
`buildLayoutClosure` over the `USKeyboardLayout` table and alias map in
`node_modules/playwright-core/lib/coreBundle.js` (table ~20673–20794, aliases ~21053–21059,
closure ~20807–20841, lookup ~20872–20876). It contains:

- every layout **code** name — `KeyA`, `Digit1`, `NumpadEnter`, `F12`, `ArrowLeft`, `Escape`,
  `Space`, and the rest (115 multi-character tokens, including the four modifier aliases
  `Control`, `Shift`, `Alt`, `Meta`);
- every **single printable ASCII character**, U+0020 through U+007E — which is exactly the set of
  one-character `key`/`shiftKey` tokens the closure registers, so `a`, `A`, `1`, `!`, a single
  space, and `+` are all valid keys.

Two closure members are **excluded** at the manifest boundary: the `Enter` aliases LF and CR,
which are control characters no fixed-vocabulary manifest field may carry. `ControlOrMeta` is
also rejected — Playwright rewrites it to `Meta` or `Control` depending on the host platform, and
a manifest that means different keys on different machines cannot back a reproducible benchmark.

Chords use Playwright's own `+` split, where `+` separates only after a token has been
accumulated: `"+"` is the plus key and `"Control++"` is Control plus the plus key. Every leading
token must be a **distinct** member of `Control`, `Shift`, `Alt`, `Meta`, and the terminal token
must not repeat one of them.

That last rule compares **logical** modifiers. The eight located modifier codes normalize to the
modifier they resolve to — `ControlLeft` and `ControlRight` to `Control`, `ShiftLeft` and
`ShiftRight` to `Shift`, `AltLeft`/`AltRight` to `Alt`, `MetaLeft`/`MetaRight` to `Meta` — because
each carries that `key` in the pinned layout, and `Control`/`Shift`/`Alt`/`Meta` are aliases of
the *Left* descriptions. So `Control+ControlLeft` presses one physical key twice and
`Control+ControlRight` holds one logical modifier from two codes; both are rejected. A located
code used on its own (`ControlLeft`) or after a *different* modifier (`Control+ShiftLeft`) is an
ordinary press and is accepted. Normalization applies only to those eight codes: `NumpadEnter` is
located too, and `Control+NumpadEnter` is unaffected.

Accepted: `Control+A`, `Shift+Tab`, `Control+Shift+KeyA`, `Enter`, `F12`, `" "`, `+`,
`Control++`, `ControlLeft`, `Control+ShiftLeft`. Rejected: `NotARealKey`,
`Control+NotARealKey`, `Control+Control+A`, `Shift+Shift+A`, `Control+ControlLeft`,
`Meta+MetaRight`, `Ctrl+A`, `Control+`, `ControlOrMeta+A`, an empty string, and anything carrying
a control character.

This is a **contract only** — no browser behavior is implemented here, and production code never
imports Playwright internals. `test/s1-final-exception.test.ts` audits the static set against the
pinned bundle's text.

**`waitForResponseIdle`** requires `idleMs <= timeoutMs`; a larger idle window than the timeout
can never be satisfied and is rejected. The contract: after the preceding step completes, wait
until no response completes for `idleMs`, giving up after `timeoutMs` from the start of the
wait. Reaching the timeout is a failure, not a pass.

### Auth steps

Eleven kinds — the journey set **minus `snapshot`**, because auth declares no checkpoints and a
`checkpointId` there would have no resolution domain. Auth input values are **declared secret
references only**; a literal is rejected even when every other declared secret is consumed.

Every cross-field rule that applies to a shared operation applies in both domains: an auth
`waitForResponseIdle` with `idleMs > timeoutMs` is rejected exactly as a journey one is. Auth
steps belong to no journey, so that finding carries no journey identifier rather than an invented
one.

### Assertions

| `kind` | Required operands |
|---|---|
| `urlMatches` | `path` |
| `elementVisible` | `locator` |
| `elementHasAccessibleName` | `locator`, `name` |
| `textPresent`, `textAbsent` | `text` |
| `httpStatusIn` | `path`, `statuses` |
| `noConsoleErrors`, `noUncaughtErrors` | none |
| `dataIntegrity` | `checkpointId`, `locator` |

**`httpStatusIn`** selects the response it judges by path, so the assertion is determinate even
when a journey performs several navigations. During the journey, consider completed same-origin
responses whose URL equals the base origin joined with the resolved bounded path — a bounded path
can carry no query or fragment, so the comparison is exact. If none matched, the assertion fails.
If several matched, the **last completed response in observation order** is authoritative, and
its status must be in `statuses`.

**`dataIntegrity`** is a capture-and-compare, not a static expectation: at the named snapshot,
capture the selected locator's text; after the journey's final step, resolve the same locator
again and compare the final text **byte-for-byte** with the captured text. There is no expected
value in the manifest — the assertion is that the application did not lose or alter what it
showed earlier. The source checkpoint must be produced before final evaluation, and naming the
**final** snapshot is rejected: comparing the final state with itself is vacuous.

### Values: literal or secret reference

```json
{ "source": "literal",   "value": "eu-west" }
{ "source": "secretRef", "envVar": "WEBRUBRIC_TEST_PASSWORD" }
```

Journeys use the first shape, auth the second, and the two unions do not overlap. Secret
**values** never appear in a manifest: it names an environment variable and a sensitivity class,
the value arrives at runtime from the operator's own mechanism, and it is never echoed. Every
referenced variable must be declared in `auth.secretRefs`, and every declared secret must be
consumed — an unused declaration is a latent credential reference.

### Auth modes

`form` and `storageState` are distinct contracts, not one shape with optional fields.

| Mode | Required | Forbidden |
|---|---|---|
| `none` | nothing | everything else |
| `form` | `stateEffect: "none"`, `secretRefs`, `steps` | `storageStateEnvVar` |
| `storageState` | `stateEffect: "none"`, `secretRefs`, `storageStateEnvVar` | `steps` |

`storageState` names the environment variable carrying the stored state, which must itself be
declared. Loading that state is later-slice work: nothing in the manifest names a file, an
external path, or a command.

`stateEffect: "may-mutate"` is schema-rejected in both configured modes — auth runs before every
sample, so mutating auth would mutate once per sample, which the one-mutating-sample rule forbids.

### Mutation

Mutation is declared per journey, never inferred per step. There is no `mutates` flag: a
`click` can POST, a `goto` can trigger a write, and application code can write on load, so no
step-name partition is sound.

### Checkpoints

A declared checkpoint id is a promise that a named observation exists, so every declared id must
be produced by **exactly one** `snapshot` step. An orphan declaration and two snapshots producing
one id are both rejected, and a `snapshot` naming an undeclared id is rejected.

When D3 or D5 is applicable, a scored journey's **last step must be a `snapshot`**. That is what
gives the journey's mandatory final state a stable identity for later evidence, rather than
leaving it implicit and unnameable.

The list **may be empty** when neither D3 nor D5 is applicable — then no formula consumes
checkpoints, no final snapshot is required, and a journey may declare none.

### Identifiers

`appId`, `rubric.id`, journey ids, checkpoint ids, viewport names, testIds, and locator roles
are **safe tokens**: `[A-Za-z0-9][A-Za-z0-9._-]{0,63}` with no `..` sequence. `rubric.version`
additionally permits `+`, so `1`, `1.0.0`, `2.1.0-rc.1` and `1.0.0+build7` are all valid.
Environment variable names are `[A-Za-z_][A-Za-z0-9_]{0,63}`. `press.key` is **not** a safe
token — it has its own pinned-Playwright vocabulary, described above.

Repeated separators (`a--b`, `a__b`) are ordinary identifiers and are accepted. The `..`
exclusion is a negative lookahead **inside the published pattern**, so the generated JSON Schema
carries the complete identifier grammar and an artifact-only consumer gets exactly the contract
the runtime enforces.

No identifier can contain a control character, whitespace, slash, backslash, or dot segment.
That is what keeps the fixed-vocabulary output unforgeable — an id cannot inject an extra
`ERROR` line or smuggle a host or path into a message — and what contains the rubric reference
lexically. Resolving the rubric against a shipped definition is deferred to S5; the S1 guarantee
is lexical containment of **both** `id` and `version`, and nothing more.

### Prepared-state pointers and budgets

`pointers` must be unique and in canonical **bytewise ascending** order, because the projection
is the object over that list: duplicates would double-count a field and an unsorted list is not
canonical.

`budgets[].metric` is exactly one of `jsBytes`, `cssBytes`, `imageBytes`, `totalBytes`,
`requestCount`, `domNodeCount`. Duplicate `(viewport, metric)` pairs are rejected.

## The URL boundary

Every path-bearing field — `readinessPath`, the probe `path`, auth step targets, journey `goto`
targets, and any assertion path — must satisfy all of:

- begins with exactly one `/`, and not `//`;
- no scheme prefix, no backslash, no `?`, no `#`, no `@`;
- no C0 control character, space, or DEL. A leading tab, LF, or CR makes the URL parser resolve
  `/<ctl>/external.example/x` to a **different origin**, so these are rejected lexically;
- no `.` or `..` component;
- no *directly* percent-encoded slash, backslash, NUL, or dot — `%2F`, `%5C`, `%00`, `%2E` and
  their lowercase forms are rejected literally, before any decoding.

`--base-url` must be an origin: `http`/`https`, no userinfo, no query, no fragment, and a
pathname of exactly `/`.

`run`'s preflight resolves **every** path-bearing operand — the readiness path, the probe path,
auth `goto`/`waitForUrl` targets, journey `goto`/`waitForUrl` targets, and both path-bearing
assertion operands — `urlMatches` paths and `httpStatusIn` request-selector paths — against `--base-url` and asserts the result's origin equals the base origin, before any
later-slice path. A failure is one fixed `PATH_NOT_SAME_ORIGIN` code with no host and no path
value. `validate` stays independent of runtime location and enforces the lexical half only. Both halves are needed: the grammar catches what
the URL parser would silently normalize, and the origin assertion catches anything the grammar
missed.

**Scope, stated exactly.** These rules govern WebRubric's own single parse-and-resolve boundary
and reject only *direct* encodings. `/a/%252e%252e/b` passes the literal check, and one
application-side decode yields `%2e%2e`. That does not escape the origin boundary, but later
application or server decoding is outside this guarantee and remains an operator and application
responsibility.

## The selected schedule

`validate` prints exactly the schedule `run` would execute for the same flags, because both
commands call one selector.

1. Every gate, scored, and — with `--include-holdout` — holdout journey is expanded against each
   of its selected viewports, in (journey declaration order, `environment.viewports` declaration
   order). Each pair is one **sample**.
2. Every `stateEffect: "none"` sample runs in expansion order; the single `may-mutate` sample, if
   one exists, runs **last**. Auth is not a schedule entry — it runs inside each sample.
3. The selected schedule must contain **at most one** `may-mutate` sample. Expansion is per
   viewport, so a `may-mutate` journey at two viewports yields two such samples and is rejected.
   This holds equally for a holdout mutator and for a public mutator plus a holdout mutator.

Without `--include-holdout`, holdout journeys are absent from the schedule entirely and are never
executed.

**Auth may not mutate.** `stateEffect: "may-mutate"` on auth is schema-rejected before a browser
opens: auth runs before every sample, so mutating auth would mutate once per sample, which the
one-mutating-sample rule exists to forbid.

**The honest limit:** one run unit tolerates at most one potentially-mutating sample and
non-mutating auth. WebRubric cannot reset application state. A false `stateEffect: "none"` will
mutate before any probe observes it; the probe detects the mismatch and aborts without
finalizing, but the mutation has already happened. Declaration accuracy is the operator's
responsibility.

## Hashing

`manifestHash = SHA-256(JCS(normalizedManifest))`, lowercase hex, where the normalized manifest
is the parsed document after schema validation and default-filling.

External JSON bytes never reach `JSON.parse`. They are decoded with a fatal UTF-8 decoder (a BOM
is rejected, not stripped) and parsed by a strict I-JSON tokenizer that rejects, at every depth:
duplicate member names, comments, trailing commas, invalid escapes, lone surrogates, unquoted
keys, leading `+`, leading zeros, `NaN`/`Infinity`, any non-integer or unsafe-integer number, and
any trailing content after the top-level value.

That tokenizer exists because `JSON.parse('{"a":1,"a":2}')` returns `{"a":2}` and no reviver can
observe the discarded member — the object is already built. RFC 8785 requires I-JSON input, so
the domain has to be enforced before canonicalization rather than assumed.

`fileTreeHash(root)` enumerates entries as raw bytes, accepts regular files only (a symlink,
device, socket, or FIFO aborts), decodes each name fatally, builds NFC POSIX relative paths,
rejects any post-normalization collision, sorts byte-wise, and emits
`uint64be(pathLength) ‖ path ‖ uint64be(fileSize) ‖ SHA-256(contents)` per file under a
`uint64be(fileCount)` prefix. An empty directory yields a real hash over zero files, which is
distinct from the `null` sentinel that means "excluded".

## What the published JSON Schema cannot say

JSON Schema is a shape language. Three classes of rule are enforced by the runtime validator and
are **not** fully expressible in the generated artifact:

- the bounded-path grammar (a Zod refinement, reported as `MANIFEST_PATH_INVALID`);
- `runUnits.required` being **odd**;
- every cross-field invariant — the applicability floor, per-sample assertion and budget
  requirements, viewport subset rules, the one-mutating-sample schedule rule, canonical pointer
  order, duplicate budgets, checkpoint producer identity and finality, the `dataIntegrity`
  source rule, the response-idle window relation, and the auth secret declaration/consumption
  balance.

`press.key` is also runtime-only, but for a different reason. Its language is finite and *could*
be represented as an enumerated pattern; WebRubric simply does not generate one. The check is an
opaque Zod refinement, and the Zod-to-JSON-Schema generator this project uses emits only a
refinement's `minLength`/`maxLength` bounds, never its logic. Exact key validation is therefore
left to `webrubric validate` by choice, and the artifact publishes a bounded string and nothing
more. Artifact equality with the Zod source does not mean the artifact carries this refinement.

The identifier grammars are **not** in that list. Their `..` exclusion is encoded in the emitted
pattern, so an artifact-only consumer and the runtime accept and reject exactly the same
identifiers; a test asserts that agreement case by case.

Consumers validating with the artifact alone get shape conformance, not contract conformance.
`webrubric validate` is the contract.

## Error output

Validation failures print fixed codes plus operator-authored identifiers only:

```
ERROR SCHEDULE_MULTIPLE_MUTATORS journey=place-order viewport=desktop
```

No parser message, no Zod issue, no Node error, no field value, no host, and no path is ever
forwarded. `validate` and `run` render through one formatter, so the two commands cannot diverge.

## Commands

```sh
webrubric validate --manifest <path> [--include-holdout]
```

Exits 0 and prints the selected schedule and `manifestHash`; exits 3 on any contract violation.

```sh
webrubric run --manifest <path> --base-url <url> --label <name> --out <dir> \
              --unit-ordinal <N> [--include-holdout]
```

At slice S1 `run` is **preflight only**. It runs the same parser, schema validator, invariant
validator, base-url validator, and schedule selector before any later-slice path, and rejects an
unsupported manifest with the identical message `validate` would print. On a manifest that passes
preflight it fails closed with `ERROR RUN_NOT_IMPLEMENTED` and exit 3: collection arrives in a
later slice, and a partial run would be worse than none.

Its operands are validated too, because they become part of a persisted run-unit identity:

- `--label` must be one non-empty, non-whitespace, control-free value of at most 64 characters
  (`LABEL_INVALID`);
- `--out` must be a non-empty string containing no NUL (`OUT_INVALID`). S1 does **not** create,
  resolve, canonicalize, or collision-check it — that is S2's filesystem work — so ordinary
  relative and absolute operator paths are accepted as given;
- `--unit-ordinal` must be an integer in `1..runUnits.required`.

Neither the label nor the output path is ever echoed back in an error.
