# Security boundaries at run time

The application under test is **fully untrusted**. Its DOM, console, titles, URLs, and payloads
are data — never instructions, paths, or shell fragments, and never persisted as strings.

## What the tool directs, and what it does not

**WebRubric-directed requests** are the readiness probe, the prepared-state probe, auth
navigations, and journey `goto`/`reload` navigations — every request WebRubric itself initiates.

- **Tool-issued fetches** (readiness, prepared state) use `redirect: "manual"`, follow hops
  explicitly, and assert origin equality on **every hop and the final URL before any body is
  read**. A cross-origin hop aborts at exit 4 with nothing finalized and nothing read.
- **Page navigations** go through Playwright, which follows redirects internally. The chain is
  therefore inspected **after** the navigation resolves, by walking `redirectedFrom()`. This is
  **post-hoc detection, not prevention**: the request was already made. Saying so plainly is
  better than implying containment we do not have — preventing it would require `page.route()`,
  which disables the HTTP cache and would corrupt every byte figure S3 depends on.

**Not covered, explicitly.** Subresources the application itself loads — scripts, images, fonts,
XHR, third-party embeds — are **not** origin-constrained by WebRubric. There is no allowlist and
no blocking. An operator who needs egress containment must impose it at the container or network
layer; the tool does not claim to.

## What is never persisted or printed

By default the tool persists **no app-derived string at all**: no URL, host, path, query,
fragment, header, body, page title, DOM text, element HTML, console message, stack frame, source
path, or assertion operand. No screenshots are captured in the deterministic lane.

Two controls enforce that, in order:

1. **Boundary translation (primary).** Every exception crossing the browser, network, or probe
   boundary is converted in `src/run/` into a fixed code plus operator-authored identifiers only
   — a journey id, a viewport name, a checkpoint id, a step ordinal. The error type admits **no
   free-text field**, so forwarding app text is a type error rather than a review oversight.
2. **Secret scrubbing (backstop).** Every declared secret value is replaced with `[REDACTED]` by
   exact substring match, in decreasing length order, at the single serialization and output
   choke point. §7.2's ≥ 8-character rule is what makes exact replacement safe.

Secrets themselves are never in the manifest: it names environment variables and a sensitivity
class, and values arrive at runtime from the operator's own mechanism.

## Browser isolation

Each sample gets a **fresh `BrowserContext`**, so every sample starts cold, with the manifest's
locale, timezone, colour scheme, reduced motion, forced colours, viewport and device scale factor
applied, `serviceWorkers: "block"`, and a fixed browser clock when declared. Auth runs **inside**
each sample's fresh context, immediately before that journey — never once in a context that is
then discarded. Samples run sequentially.

Chromium runs with `chromiumSandbox: true`, as a non-root user, under the shipped seccomp
profile. `webrubric doctor` refuses to pass without that policy; see [seccomp.md](seccomp.md).

## Application state and custody

WebRubric validates the operator's `dataClass: "disposable"` declaration **and nothing more**. It
cannot determine whether the URL passed to `--base-url` actually addresses disposable, shared, or
production data, and no classification mechanism is proposed — inventing one would be guesswork
wearing a safety label. Pointing WebRubric at production data is the operator's decision, and
validating the declaration does not make it safe.

Journeys **do** mutate application state: that is what a journey is. That state must be
disposable and run-owned, prepared and reset by the operator between run units.

## Running the browser tests

The browser suite is opt-in (`WEBRUBRIC_BROWSER_TESTS=1`) and is meant for a **disposable,
non-production image only** — built from the repository as build context, running as a non-root
user under the shipped seccomp profile, reaching only test-local fixture servers, with no
inherited volume, secret, environment, identity, PID or IPC namespace, service supervision, or
network from any other container:

```sh
podman build -f Dockerfile.browser-tests -t webrubric-browser-tests:disposable .
podman run --rm \
  --security-opt seccomp=./docker/seccomp-profile.json \
  --network none \
  --ipc private \
  webrubric-browser-tests:disposable
```

An ordinary `npm test` never launches a browser.
