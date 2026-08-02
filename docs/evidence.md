# The run unit

`webrubric run` collects exactly one **run unit** and finalizes it atomically. It collects; it
never judges. No dimension, gate verdict, score, stability figure, or comparison is produced
here — those are derived later, by `score` and `compare`, from the unit alone.

## Layout

```
<unit-dir>/
  unit.json          collection outcome: status, label, ordinal, timestamps, sample identity
  score-input.json   the canonical scoring subset
  index.json         [{ path, bytes, sha256 }] over every other artifact
  index.sha256       hex SHA-256 of JCS(index.json parsed)
```

All four are defined in `run.v1.schema.json`, so a consumer can validate a complete unit from the
package alone. `index.sha256` is not a JSON document: its definition pins the whole file to exactly
64 lowercase hex digits and one LF, and `verifyUnit` validates it with that same definition rather
than a separate copy that could drift.

`schema/run.v1.schema.json` is generated from the Zod source of truth in
`src/evidence/run-schema.ts`, and `npm run check:schema` fails if the two drift.

## What `score-input.json` carries

Everything a later slice needs to derive from this unit **without the manifest on disk**:

- identity and provenance — `appId`, `rubric{id,version}`, `manifestHash`, `fixtureHash`,
  `holdoutHash`, `holdoutMode`, `label`, `unitOrdinal`, `runUnits.required`, `diagnostic`;
- the contract — `viewports`, `journeys` (id, tier, `weightMilli`, viewports) for the tiers the
  selected mode executes, `budgets`, `applicability`, `auth.stateEffect`;
- the observation — `preparedState.expectedDigest` and `observedDigest`;
- the schedule — `selectedSchedule`, the actual ordered samples for the selected mode;
- the environment — `environmentFingerprint`, including `measurementEngineVersion` and its own
  digest, so comparability is one equality check.

A test deletes the whole benchmark root after a run and asserts the unit still answers all of it.

### Deferred by design

These §11.2 fields are **absent at S2** and are owned by later slices. None is stubbed: a
defaulted zero or a fabricated hash is indistinguishable from a real one to whoever reads the
unit next, and §11.2 is explicit about that risk for the D2 counters.

| Field | Owner |
|---|---|
| `measurements/` — D1 p/n, the five D2 distinct counters, D4 aggregates, D5 check values, D3 rules | S3 probes |
| gate observations / V1–V6 verdicts | S4 |
| `rubricDefinitionHash`, `scoreAlgorithmVersion`, weight/curve/penalty/check tables | S5 (`src/rubric/`) |
| per-assertion identity and pass counts | S4 |

`schema/run.v1.schema.json` therefore describes the S2 artifacts only. When S3 adds
`measurements/`, it adds the five distinct counters as **required** fields with no default, as
§11.2 requires.

## Atomic finalization

Everything is written into a temporary directory **in the same parent** as the destination, and
the unit becomes visible by **one rename**. The observable states are "not finalized" and
"finalized and valid", with nothing between.

- The commit is **exactly one syscall**: `rename(2)`, and nothing touches the destination path
  before it. So the destination is absent until the kernel makes it complete — a crash, a
  `SIGKILL`, or a power loss can never expose a partial or empty unit directory.
- No existing run unit is merged into or overwritten. Re-running into a finalized directory is
  refused.
- Ordinary failure and cancellation remove the temporary directory. That path is reached only when
  the rename did not happen, so it can never delete committed bytes.

### What the commit does with each destination

| Destination at commit time | Result |
|---|---|
| absent | the unit appears, complete |
| **empty directory** | **replaced** — it is not a run unit and holds no evidence bytes |
| non-empty directory, including any finalized unit | refused, untouched (`ENOTEMPTY`) |
| regular file | refused, untouched (`ENOTDIR`) |
| symbolic link | refused, untouched, not followed (`ENOTDIR`) |

A finalized unit always holds four artifacts, so a second writer racing the same destination is
refused by `ENOTEMPTY`. That is a property of `rename(2)` itself, not a lock, so it holds between
unrelated processes.

Replacing an empty directory is intended: it destroys nothing, and it is what lets a run recover
unaided from a destination an earlier crash left behind. Evidence is what is protected, and an
empty directory contains none.
- A signal **before** the commit finalizes nothing and exits 4. A signal **after** it exits 4
  while the committed unit stays complete and scoreable — a late signal must never relabel,
  truncate, or delete it.

## The index, and exactly what it proves

`index.json` uses the same path encoding and ordering as `fileTreeHash`: POSIX relative paths
from the unit directory, NFC-normalized, byte-wise ascending. Its path set equals exactly the
finalized regular artifacts minus `index.json` and `index.sha256`. A missing, extra, duplicate,
non-NFC, or out-of-order entry is rejected, as is a symlink or any non-regular artifact.

Artifact paths are enumerated by the same walk `fileTreeHash` uses, so they inherit its
guarantees: names are read as **raw bytes** and decoded fatally — a name that is not valid UTF-8
is refused rather than replacement-charactered into a different path — two names that normalize to
one NFC string are a collision rather than a silently dropped entry, and `lstat` means a symlink
is detected, never followed.

`verifyUnit(unitDir)` is the single surface that decides "finalized **and** valid". It answers
four questions in order: do `index.json`, `unit.json`, and `score-input.json` parse as strict
I-JSON; does each match its published schema; does the index describe exactly the artifacts
present with the right sizes and digests in canonical order; and is `index.sha256` the SHA-256 of
`JCS(parsed index)`. It returns defect codes only — never a path, a parser detail, or artifact
content.

> This index detects accidental corruption: truncated writes, partial artifacts, dropped files,
> and inadvertent edits. It does **not** detect an actor who can edit both an artifact and
> `index.json`, because both live in the same writable directory. Adversarial tamper-evidence
> requires `index.sha256` to be recorded by a party the candidate author cannot write to. Nothing
> here signs anything, and no signature is implied.

## Prepared state

The probe is a read-only GET issued by the tool, parsed with the strict I-JSON tokenizer. Each
RFC 6901 pointer must resolve to `null`, a boolean, a string, a safe integer, or an array of
those. The projection is the object over the **sorted** pointer list, and
`observedDigest = "sha256:" + hex(SHA-256(JCS(projection)))`.

The raw response and the projection stay in memory and are discarded when the probe returns.
Only the digest is persisted. That is what makes pointing the probe at an arbitrary application
endpoint safe.

`webrubric probe --manifest <m> --base-url <u>` prints that digest and nothing else, so an
operator can produce `expectedDigest` without hand-computing it.

**The probe runs at every point §7.1 requires:** once before the unit, before every sample, after
auth and before the journey body, and after every `stateEffect: "none"` sample. Any inequality
aborts at exit 4 and finalizes nothing. The single trailing `may-mutate` sample has **no**
post-journey check: WebRubric does not own the state it produces and has no basis for an
expectation about it.

**Correctness is relative to the projection the rubric owner chose.** State the pointers do not
name is not observed and cannot be verified; a `none` journey that mutates only unprojected state
will pass the postcondition. That is a property of any finite probe.

## Authentication

Authentication runs **inside every sample's own fresh context**, immediately before that sample's
journey — never once in a context that is then discarded.

- `form` drives its declarative steps in each context; every input operand is a declared secret
  reference.
- `storageState` names an environment variable whose runtime value is a serialized Playwright
  storage state. `run` decodes it **once, strictly, before the browser opens** and applies it to
  every fresh context. An absent, empty, non-I-JSON, or wrongly shaped value is `AUTH_FAILED` at
  exit 4 — never a silently unauthenticated context. The decoded value is held in memory, never
  persisted, echoed, or logged.

Both configured modes take the post-auth probe. Auth is fixed at `stateEffect: "none"`, so
authentication that moved projected state aborts there without finalizing.

## The whole-unit deadline

§19 requires every wait to be bounded: readiness, prepared-state probe, per-step, per-journey, and
**whole-unit**. Per-operation timers alone bound nothing useful — a unit made of many bounded
operations may still run for their sum plus every untimed gap between them.

One absolute budget therefore covers the whole unit: it starts before readiness and ends only after
final browser teardown. Every wait in between — the initial probe, the browser launch, and each
sample's probes, context, page, fixed clock, auth steps, journey steps and context close — is
allowed `min(its own declared timeout, whatever is left)`, evaluated *when that wait starts*. Steps
that declare their own `timeoutMs`, `waitForSelector` and `waitForResponseIdle`, are clamped the
same way as steps that take the default. **No operation ever restarts a full budget.**

The budget is *derived*, never invented: it is the sum of the declared and defaulted waits the
selected schedule will actually perform, and it includes exactly one final browser-close allowance.
Change a manifest `timeoutMs` and the budget moves with it; add a sample and it grows by one
sample's worth.

**One deadline, two views.** Collection draws from a view of the absolute deadline that holds the
final-close allowance back, so collection runs out of time while the browser can still be shut down
*inside the same budget*. The close then gets `min(its lifecycle cap, what is left of the unit)` —
funded from the reserve, never from a grace period bolted onto the end. A unit is therefore bounded
by its budget, with no `+ grace` term.

Exhaustion of the unit budget is reported as the fixed exit-4 lifecycle code with no detail
attached, including when it surfaces as a step failure or inside authentication. An operation that
exhausts its *own*, genuinely shorter timeout keeps its own specific code. Teardown failure never
overwrites a finding collection already produced, and a collection that succeeded is still not
finalized if the browser cannot be shown to have closed.

## Environment fingerprint

Alongside the pinned container image and browser build, the fingerprint records the **actual**
Node and `playwright` versions that collected the unit, read from the running process and the
installed package rather than from the declared image tag. Two units collected under different
engines must not compare as equal. Later-slice tool identities — the axe-core version behind the
S3 accessibility probe — are deferred, not omitted: recording a placeholder now would be
indistinguishable from a real value.

## Operator reset

Repeats are separate `run` invocations, because only the operator can reset disposable state
between them. The pre-sample probe is what refuses to proceed if they did not. A cancelled or
failed unit, or the trailing `may-mutate` sample, may leave data mid-journey; restoring it is the
operator's job. WebRubric takes no custody of application data and owes no rollback for it.

## Diagnostics

`--capture-diagnostics` sets `diagnostic: true` on the unit and on `score-input.json`. Everything
it could add is scrubbed through the same choke point, and it never leaks into the default path.
It is recorded now so `score` can honour it later; §10 row 15 makes any diagnostic unit
unconditionally non-comparable, which `compare` enforces at S5.
