# The seccomp profile

`docker/seccomp-profile.json` is the container-runtime syscall policy WebRubric requires. The
application under test is fully untrusted (plan §6.2 B2), so the browser runs non-root under
this profile, and `webrubric doctor` refuses to pass without it.

## Provenance

| | |
|---|---|
| Upstream work | `moby/profiles`, `seccomp/default.json` — the profile Docker ships as its default |
| Upstream version | tag `seccomp/v0.2.3`, byte-identical to the copy vendored by Docker Engine `29.7.1` at `vendor/github.com/moby/profiles/seccomp/default.json` |
| Upstream SHA-256 | `536529b665dd0972c37bfb569f5d4ac8a53592e7b00752bc39ff063ca9864c74` |
| Upstream license | Apache-2.0 — copy at [`third-party/moby-profiles/LICENSE`](../third-party/moby-profiles/LICENSE) |
| Upstream NOTICE | the upstream repository ships no `NOTICE` file, so Apache-2.0 §4(d) requires none |
| Derived file | `docker/seccomp-profile.json`, SHA-256 `5e484ba0a57fb395761d0207a2d3175927f16696d32ff7d2a94c9f1ae22908c0` |
| Modified by | Virtunet B.V., 2026-08-01 — Apache-2.0 §4(b) modification notice, also carried in the file's own `comment` fields |

Reproduce the baseline and diff it:

```sh
curl -fsSL -o /tmp/default.json \
  https://raw.githubusercontent.com/moby/profiles/seccomp/v0.2.3/seccomp/default.json
sha256sum /tmp/default.json docker/seccomp-profile.json
```

An earlier revision of this repository vendored Playwright's `utils/docker/seccomp_profile.json`
unchanged. That file is an older snapshot of the Docker default and allows `socket` for **every**
domain, including `AF_ALG`, and allows `socketcall`. It is not shipped here.

## What was changed, and why

The transformation is exactly the four steps below. It was applied mechanically, and every
retained syscall group was then compared field-by-field against its upstream original: 28
retained groups, **zero** structurally divergent, 5 dropped for architecture, 1 added.

1. `archMap` — upstream's nine architectures with their sub-architectures — is replaced by
   `"architectures": ["SCMP_ARCH_X86_64"]`.
2. The five syscall groups whose `includes.arches` excludes `amd64` are dropped
   (`ppc64le`, `arm`/`arm64`, `s390x`, `riscv64`, and the s390 `clone` argument-order variant).
3. `socketcall` is removed from the general allow list, and that group gains a `comment`
   recording the removal.
4. One group is appended, allowing `clone`, `setns`, `unshare` unconditionally, with a
   `comment` recording the addition.

`defaultAction` (`SCMP_ACT_ERRNO`) and `defaultErrnoRet` (`1`, EPERM) are carried over from
upstream unchanged. The file is re-serialized as tab-indented JSON with a trailing newline, so
it is structurally — not textually — identical to upstream outside those four steps.

An earlier revision dropped `defaultErrnoRet` entirely. That was an undocumented delta rather
than a decision: the runtime's fallback happens to be EPERM too, so the observed behaviour did
not change, but the profile no longer said what upstream says. It is restored.

**Added — the only relaxation beyond the current Docker default:**

- `clone`, `setns`, `unshare` are allowed unconditionally, in one added rule. Upstream allows
  `setns` and `unshare` only when the container holds `CAP_SYS_ADMIN`, which WebRubric never
  grants, and allows `clone` only with the namespace flags masked off. Chromium's namespace
  sandbox creates a user namespace, so without this the browser cannot start sandboxed. This is
  the same relaxation Playwright documents, applied to the *current* baseline rather than an old
  one.

**Removed — two deletions, both of things that cannot apply to this image:**

- `socketcall`, from the general allow list. It is the i386 socket multiplexer, has no x86_64
  entry point, and would otherwise be a second route to socket domains. It is now denied by the
  profile's `defaultAction`.
- The syscall groups that exist only for other architectures — `arm`/`arm64`, `ppc64le`,
  `s390x`, `riscv64`, and the s390 `clone` argument-order variant — together with every
  architecture other than `SCMP_ARCH_X86_64`, including the 32-bit `x86`/`x32`
  sub-architectures.

Result: 33 syscall groups become 29, and 380 unconditionally allowed syscall names become 370.

**Retained verbatim, and load-bearing:**

- The upstream `socket` rules, which allow only domains `< 38`, `== 39`, and `> 40`. Domain 38
  is `AF_ALG`, the kernel crypto API; domain 40 is `AF_VSOCK`. Both stay unreachable.
- **All fourteen upstream capability gates**, unchanged, including `chroot` under
  `CAP_SYS_CHROOT`. A gated rule is not an unconditional allow: it takes effect only when the
  container actually holds that capability. WebRubric adds no capability — `CAP_SYS_CHROOT` is
  part of the container runtime's own default set — and Chromium's sandbox calls
  `chroot("/proc/self/fdinfo/")` while setting up the zygote.

  An earlier revision of this repository deleted every capability-gated rule on the reasoning
  that untested rules should not ship. That was wrong and it was caught by running the browser:
  under that profile `chromium.launch({ chromiumSandbox: true })` died with
  `Check failed: sys_chroot("/proc/self/fdinfo/") == 0` and a fatal zygote error, while the same
  browser launched fine under the runtime defaults. Removing a baseline rule is a defect in the
  same way adding a permission is, and the checker now fails on both.
- `clone3` keeps the upstream `ENOSYS` rule so glibc falls back to `clone`.

`scripts/check-seccomp-profile.mjs` gates this in two layers:

- **A SHA-256 over the profile's raw bytes.** This is the complete check. Any change — a
  substituted syscall name, an errno, an argument operator, an `includes`/`excludes` field, even
  a change of indentation — fails it.
- **Semantic projections**, kept because they name *what* drifted: `defaultAction`,
  `defaultErrnoRet`, the architecture list, group count, unconditional-syscall count, the
  fourteen gates by name and size, the exact set of syscalls reachable without their capability,
  the three `socket` domain rules, `chroot`'s gate, the `clone3` rule, and the single namespace
  rule.

The projections are not sufficient on their own, and were not before this was added: an
independent reviewer substituted `add_key` for `accept` and every projection still passed. Only
the digest caught it.

The digest is a **regression** control, not an authenticity control. It proves the profile has
not changed since it was reviewed. It proves nothing against an actor who can edit both the
profile and the expected constant — like the evidence index described in the plan, this checker
is not self-authenticating. Updating the constant is a re-review event, not a routine edit.

## Scope of the claim, stated honestly

- The profile is **amd64 only**. On any other architecture every syscall falls to
  `SCMP_ACT_ERRNO` and the container will not run. That is deliberate: a profile carrying
  architectures nobody tested would be a claim, not a control.
- Seccomp filters syscalls. It does not substitute for the non-root user, for AppArmor or
  SELinux, or for kernel patches. No statement is made about protection on kernels or
  architectures this repository does not exercise.
- `doctor` makes three observations about the policy: a filter is loaded
  (`/proc/self/status` mode 2), a user namespace **can** be created, and an `AF_ALG` socket
  **cannot**. It does **not** prove the loaded filter is byte-identical to this file. An
  operator who supplies a different profile with the same two behaviours will pass. What
  `doctor` establishes is that the container is filtered, that the sandbox capability the
  browser needs is present, and that the kernel crypto API this profile closes is closed.

  Why both behavioural observations are needed — this was learned by running the matrix, not
  by reasoning about it:

  | Policy | user namespace | `AF_ALG` | `doctor` |
  |---|---|---|---|
  | this profile | allowed | denied | exit 0 |
  | Docker's current default | denied | denied | exit 3 |
  | Podman 4.9.3's default | **allowed** | **allowed** | exit 3 |
  | `seccomp=unconfined` | allowed | allowed, and mode is 0 | exit 3 |

  An earlier revision checked the namespace alone. Under Podman 4.9.3 that passed with no
  profile supplied — rootless containers need user namespaces, so its default permits them —
  and `doctor` wrongly exited 0. The `AF_ALG` observation is what separates the required
  policy from a permissive default; the namespace observation is what separates it from a
  restrictive one. Neither alone is sufficient.

- Both observations are scoped to the **pinned amd64 image and the runtimes actually
  exercised**. The `AF_ALG` probe runs `/usr/bin/python3` (3.12.3 in the pinned image) with a
  fixed script, reads only its exit status, and treats a missing interpreter, a timeout, a
  signal, or any errno other than `EPERM`/`EACCES` as a failed check. No claim is made about
  other images, architectures, or container runtimes.

- `doctor` checks the *policy*; it does not launch a browser. That the profile actually permits
  a sandboxed Chromium is a separate fact, and it is asserted by the CI container job, which
  launches Chromium with `chromiumSandbox: true` under the shipped profile as the non-root user
  with no added capability. The two are independent: a policy that passes `doctor` and breaks
  the browser is exactly the defect that produced this revision.

## Applying it

A seccomp profile is applied by the container runtime, never by a Dockerfile:

```sh
docker run --rm --security-opt seccomp=./docker/seccomp-profile.json webrubric:dev doctor
```
