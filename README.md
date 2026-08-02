# WebRubric

A small TypeScript/Node CLI that answers one question:

> Under a fixed, externally-owned, versioned rubric and manifest, does the **candidate** build
> of a web application score better or worse than **baseline** on browser-observable outcomes —
> and is that comparison valid at all?

Three statements bind every WebRubric report and are not softenable:

1. **The rubric is a declared human position, not universal truth.** WebRubric scores
   conformance to a written, versioned, externally-owned rubric and explicit budgets. Two
   honest rubrics can disagree. The contribution is that the rubric is inspectable and applied
   identically to both sides — not that it is correct.
2. **Score *derivation* is deterministic; score *measurement* is not.** A numeric comparison is
   emitted only after repeated matched run units clear a stability gate; otherwise the
   aggregate is withheld, not estimated.
3. **Evidence is not self-authenticating.** The integrity index detects accidental corruption.
   It does not detect an actor who can edit both an artifact and the index.

## Status

Slice **S1** — the manifest contract. Implemented commands are `doctor` and `validate`. `run`
exists as a **preflight-only** surface: it validates the manifest, the `--base-url`, and the
selected schedule exactly as `validate` does, then fails closed, because collection is not
implemented yet.

No product command, no measurement path, no scoring, and no journey opens a browser. Run units,
evidence, probes, scoring, and comparison arrive in later slices.

One browser does launch in this repository: CI runs a single fixed sandbox smoke that opens
in-memory content and closes, purely to prove the seccomp profile still permits a sandboxed
Chromium. It is infrastructure verification, not product functionality — it measures nothing and
reads no application.

## Requirements

Node.js 24 (the pinned container image ships Node 24). Playwright is pinned to exactly
`1.62.1` and the container base to `v1.62.1-noble` by digest, because the browser build, OS,
and fonts are part of what a measurement means.

## Install and build

```sh
npm ci
npm run build
```

## `webrubric doctor`

`doctor` asserts the runtime preconditions the scored lane depends on. It observes them; it
does not read them from configuration.

| Check | Passes when | Why |
|---|---|---|
| `playwright-version` | the resolved `playwright` package version equals the version recorded in the image's own filesystem metadata | Playwright cannot locate browser executables when they differ |
| `non-root-user` | the effective uid is not 0 | the image runs as root by default, which disables the Chromium sandbox against an untrusted application |
| `seccomp-filter` | `/proc/self/status` reports `Seccomp: 2` | an unfiltered container is not the environment WebRubric measures in |
| `namespace-policy` | creating a user namespace actually succeeds | Chromium's sandbox needs it, and Docker's default profile denies it |
| `af-alg-policy` | `socket(AF_ALG, SOCK_SEQPACKET, 0)` is refused with `EPERM`/`EACCES` | the required profile denies the kernel crypto API, which permissive defaults allow |

Exit codes: **0** when every precondition holds, **3** when any fails. Every check fails
closed — a precondition that cannot be observed, or a probe that cannot run, is a failed
precondition, never an assumed one. Two process-level codes apply to every command: an unknown
internal failure exits **6** printing only `INTERNAL_ERROR`, and cancellation by
`SIGINT`/`SIGTERM` exits **4** printing only `CANCELLED`. Neither ever forwards an
application-supplied string.

The version `doctor` compares against is read from a file the build writes into the image, not
from an environment variable, so no variable a caller sets can forge it and the unprivileged
runtime user cannot rewrite it in an unmodified image. It is **not** operator-proof: whoever
runs the container can bind-mount over that path, and a derived image can rewrite it as root.
`doctor` is a precondition check against a build-authored marker — not attestation of the OCI
image or of the installed browser. Confirming that the running image is the pinned digest is the
job of whatever orchestrates the run; that the browser actually launches sandboxed under the
profile is gated separately in CI. Run outside the image, `doctor` reports `image metadata
absent` and exits 3.

The last two checks are one piece of evidence, not two independent ones. Neither alone
identifies the policy: Docker's default profile denies the user namespace but also denies
`AF_ALG`, while Podman 4.9.3's default permits both. Only a runtime that permits the namespace
**and** refuses `AF_ALG` is behaving like the required profile. `doctor` still does not claim
the loaded filter is byte-identical to the shipped one — see the scope note in
[docs/seccomp.md](docs/seccomp.md).

## `webrubric validate`

```sh
webrubric validate --manifest ./benchmark/manifest.json [--include-holdout]
```

Validates the manifest against the v1 contract and prints the **selected schedule** — exactly
the ordered samples `run` would execute for the same flags — plus the `manifestHash`. Exit 0 when
the manifest is valid, 3 otherwise, with fixed error codes and operator-authored identifiers
only. Holdout journeys appear in the schedule only under `--include-holdout`.

The contract, the URL boundary, the schedule rules, and the hashing algorithms are documented in
[docs/manifest.md](docs/manifest.md); the published JSON Schema is
[`schema/manifest.v1.schema.json`](schema/manifest.v1.schema.json), generated from the Zod
source of truth.

## Container

```sh
docker build -t webrubric:dev .

docker run --rm \
  --security-opt seccomp=./docker/seccomp-profile.json \
  webrubric:dev doctor
```

The `--security-opt` flag is **required**. A seccomp profile is applied by the container
runtime at `docker run` time and cannot be applied by a Dockerfile. Omitting it does not leave
the container unfiltered — the runtime applies its own default profile instead — so `doctor`
probes the policy behaviourally and exits 3 when the flag is omitted, when it is
`seccomp=unconfined`, and against both runtime defaults observed so far. The image runs as the
non-root `pwuser`. The profile is **amd64 only**.

`docker/seccomp-profile.json` is the current Docker default profile with two changes: the
i386-only `socketcall` and the non-amd64 architectures are removed, and the namespace syscalls
Chromium's sandbox requires are allowed. Its `AF_ALG` restriction and all fourteen of its
capability-gated rules are unchanged. No capability is added by the Dockerfile, the run command,
or CI. Provenance, hashes, and the exact modifications are in [docs/seccomp.md](docs/seccomp.md).

No image built here may be published: the pinned base image's redistribution licensing is
**unverified** and gated on a later audit ([docs/licensing.md](docs/licensing.md)).

## Development

```sh
npm run typecheck         # tsc --noEmit over src and test
npm test                  # builds, then runs the functional tests
npm run check:image-pin   # the FROM tag, digest, image metadata, pin, and lockfile agree
npm run check:seccomp     # the profile still matches its exact contract against the upstream baseline
npm run check:licensing   # required license copies are present and shipped
npm run check:schema      # schema/manifest.v1.schema.json matches the Zod source of truth
npm run generate:schema   # regenerate that artifact after changing the schema
```

`npm run check:image-pin -- --registry` additionally verifies that the pinned digest is what
the Microsoft registry still resolves the tag to.

## License

MIT, © 2026 Virtunet B.V. See [LICENSE](LICENSE) and [docs/licensing.md](docs/licensing.md).
`docker/seccomp-profile.json` is Apache-2.0; its license copy is at
[third-party/moby-profiles/LICENSE](third-party/moby-profiles/LICENSE).
