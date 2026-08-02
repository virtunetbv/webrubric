# Licensing, notices, and source availability

WebRubric is MIT licensed, © 2026 Virtunet B.V. This document records the third-party
obligations **per distributed format**, and the evidence each statement rests on. Where an
obligation has not been verified, it says so rather than asserting compliance.

Inspection was performed on 2026-08-01 against the tree locked by `package-lock.json`
(lockfile version 3) and against published upstream artifacts, not against documentation alone.

## What is actually in the locked tree

The lockfile carries 102 package entries excluding the root (`Object.keys(lock.packages)` minus
the `""` root entry; every one of them is `node_modules/`-prefixed). Most are optional
per-platform binaries that are not installed. The **runtime** (non-`dev`) closure that a production install resolves is:

| Package | Version | License | License files present in the package |
|---|---|---|---|
| `playwright` | 1.62.1 | Apache-2.0 | `LICENSE`, `NOTICE` |
| `playwright-core` | 1.62.1 | Apache-2.0 | `LICENSE`, `NOTICE` |
| `zod` | 4.4.3 | MIT | `LICENSE` |
| `fsevents` | 2.3.2 | optional, macOS only — not installed on Linux | — |

Two MPL-2.0 packages appear in the tree — `lightningcss` and `lightningcss-linux-x64-gnu`
(1.33.0), both **`dev: true`**, reached through `vitest`. They are development-only and are
pruned out of every distributed artifact (`npm prune --omit=dev` in the `Dockerfile`; the npm
tarball ships no dependencies at all).

`axe-core` is **not yet a dependency** — it arrives at slice S3. Its published 4.12.1 tarball
was inspected directly (`npm pack axe-core@4.12.1`): `package/LICENSE` is the full Mozilla
Public License 2.0 text, `package/LICENSE-3RD-PARTY.txt` is present, `package.json` declares
`"license": "MPL-2.0"`, and the source repository is `https://github.com/dequelabs/axe-core`.
The obligation this creates is stated below so that S3 inherits a decided rule rather than an
open question, but no compliance claim is made for an artifact that does not yet contain it.

## The one vendored third-party file

`docker/seccomp-profile.json` is derived from `moby/profiles` `seccomp/default.json` at tag
`seccomp/v0.2.3`, which is Apache-2.0. See [seccomp.md](seccomp.md) for the exact baseline,
hashes, and modifications.

Apache-2.0 obligations for it:

- **§4(a) — license copy.** [`third-party/moby-profiles/LICENSE`](../third-party/moby-profiles/LICENSE)
  is the upstream `LICENSE`, verified byte-identical to the canonical Apache-2.0 text published
  at `apache.org` (SHA-256 `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30`).
  `scripts/check-licensing.mjs` fails if it is absent, altered, or dropped from a distributed
  format.
- **§4(b) — modification notice.** `docs/seccomp.md` states what was changed, and the modified
  file carries the same statement in its own `comment` fields.
- **§4(d) — NOTICE.** The upstream repository ships **no** `NOTICE` file (verified by listing
  the repository contents at that tag), so no NOTICE text is required or invented here.

## Per-format obligations

### 1. npm tarball (`npm publish` / `npm pack`)

Contains Virtunet-authored MIT files — `bin/`, `dist/`, `docs/`, `schema/`, `LICENSE`,
`README.md` — the Apache-2.0 `docker/seccomp-profile.json`, and
`third-party/moby-profiles/LICENSE`. No dependency code is bundled; dependencies are declared and
fetched by the consumer's package manager, so no third-party license text has to be reproduced
for them.

**Obligation: satisfied.** MIT `LICENSE` at the tarball root; the Apache-2.0 copy, modification
notice, and attribution ship alongside the file they cover.

### 2. Container image (built from `Dockerfile`)

Bundles, in Executable Form:

- Virtunet's MIT code (`bin/`, `dist/`), accompanied by `LICENSE`, which the `Dockerfile` copies
  to `/opt/webrubric/LICENSE`;
- the runtime dependency closure in `node_modules` after `npm prune --omit=dev` — currently
  `playwright` and `playwright-core` (Apache-2.0) and `zod` (MIT). `npm ci` installs each
  package's own `LICENSE` and `NOTICE`, and nothing in the build removes them, so the Apache-2.0
  §4(a) license copy and §4(d) NOTICE text travel with the binary at
  `/opt/webrubric/node_modules/playwright{,-core}/`, and zod's MIT notice at
  `/opt/webrubric/node_modules/zod/LICENSE`;
- everything already present in the pinned base
  `mcr.microsoft.com/playwright:v1.62.1-noble@sha256:dcc5531e…` — Ubuntu 24.04, Node.js 24, and
  the Chromium, Firefox, and WebKit builds under `/ms-playwright`.

The seccomp profile is **not** copied into the image: it is applied by the container runtime
from the host, so shipping it inside would serve no purpose.

**Obligation for WebRubric's own and npm-installed bytes: satisfied.**

**Obligation for the base image: UNVERIFIED.** A digest identifies bytes; it does not establish
that redistributing those bytes carries every required license, notice, and source offer. The
base aggregates Ubuntu, Node.js, and three browser engines under many licenses, several of them
copyleft, and none of that material has been inventoried or read back here. No
compliance claim is made for it.

Consequences, binding:

- **No image built from this `Dockerfile` may be published, pushed to a registry, or otherwise
  distributed** until that inventory is performed and recorded here.
- CI builds a **transient test image** inside a single job and never pushes it. Building an image
  for one's own testing is not redistribution, so the gate above is not engaged by CI.
- The audit must cover the base's own license and source-availability artifacts and the terms
  under which Microsoft distributes it, and must replace this section with findings — not with a
  digest.

### 3. Release archive (source archive of a tagged commit)

Contains the repository as committed: MIT sources, the MIT `LICENSE`, this document,
`docs/seccomp.md`, the Apache-2.0 `docker/seccomp-profile.json`, and
`third-party/moby-profiles/LICENSE`. It contains no `node_modules`, so it bundles no dependency
in Executable Form and inherits no notice obligation for one.

**Obligation: satisfied** — the Apache-2.0 license copy and modification notice accompany the
one third-party file the archive carries.

If a future release archive ever ships a built and vendored tree, it becomes a bundled artifact
in exactly the sense the container image is, and it carries the same obligations, including the
MPL-2.0 notice below. No such archive is produced as of slice S1.

## Summary

| Format | Third-party code carried | Required today | Status |
|---|---|---|---|
| npm tarball | the vendored seccomp profile (Apache-2.0) | MIT license, Apache-2.0 copy, modification notice | satisfied |
| container image — WebRubric and npm bytes | `playwright`, `playwright-core` (Apache-2.0) | MIT license copied in; retained `LICENSE`/`NOTICE` | satisfied |
| container image — pinned base | Ubuntu, Node.js, three browser engines | full license/notice/source inventory | **UNVERIFIED — publication blocked** |
| release archive | the vendored seccomp profile (Apache-2.0) | MIT license, Apache-2.0 copy, modification notice | satisfied |

No MPL-2.0 code is distributed in any format as of slice S1. When that changes at S3, the container image
and any bundled archive gain a `THIRD-PARTY-NOTICES.md` carrying the §3.2(a) source-availability
notice — naming the package, exact version, license, and source URL — alongside the unmodified
`node_modules/axe-core/LICENSE`, before any artifact is published.
