import { chromium, type Browser, type BrowserContext } from "playwright";
import type { Manifest } from "../manifest/schema.js";
import type { Sample, SelectedSchedule } from "../manifest/schedule.js";
import { bounded, DEADLINE_EXHAUSTED_CODE, LIFECYCLE_TIMEOUT_MS } from "./bounded.js";
import { createUnitDeadlines, refuseIfExhausted, type Deadline } from "./deadline.js";
import { RunError, type RunErrorContext } from "./errors.js";
import { lifecyclePhase } from "./lifecycle.js";
import { environmentFingerprint, type BrowserIdentity, type EnvironmentFingerprint } from "./fingerprint.js";
import { createStepContext, executeStep } from "./journey.js";
import { awaitReadiness } from "./readiness.js";
import { observeState } from "./state.js";
import { decodeStorageState, type StorageState } from "./storage-state.js";

/**
 * Run-unit collection — plan §7.1, §12.1, §12.4.
 *
 * One browser, one sample at a time, a **fresh `BrowserContext` per sample** so every sample
 * starts cold (Playwright documents per-context cache isolation). Auth runs **inside** each
 * sample's fresh context immediately before that journey — never once in a context that is then
 * discarded.
 *
 * The prepared-state probe runs at every point §7.1 requires: once before the unit, before every
 * sample, after auth and before the journey body, and after every `stateEffect: "none"` sample.
 * Any inequality aborts without finalizing. The single trailing `may-mutate` sample has **no**
 * post-journey check: WebRubric does not own the state it produces and has no basis for an
 * expectation about it.
 *
 * `run` collects and finalizes. It evaluates no dimension, gate, assertion, or stability (§6.1).
 */

export interface DriverOptions {
  readonly manifest: Manifest;
  readonly schedule: SelectedSchedule;
  readonly baseUrl: URL;
  readonly secretValue: (envVar: string) => string;
  /** Checked at every safe point; when it returns true the run tears down and does not finalize. */
  readonly cancelled: () => boolean;
  /** Injectable clock, so the whole-unit deadline is testable without waiting for it. */
  readonly now?: () => number;
}

export interface CollectionResult {
  readonly observedDigest: string;
  readonly fingerprint: EnvironmentFingerprint;
  readonly samples: readonly Sample[];
}

/** Playwright's own option type for the decoded state, so the shape is checked against its API. */
type ContextOptions = NonNullable<Parameters<Browser["newContext"]>[0]>;
type PlaywrightStorageState = NonNullable<ContextOptions["storageState"]>;

/**
 * The decoder validates structure without asserting Playwright's exact cookie/origin field
 * types, which are its API's to define. This is the single narrowing point, and it is applied to
 * an already structurally validated value.
 */
const toPlaywrightStorageState = (state: StorageState): PlaywrightStorageState =>
  state as unknown as PlaywrightStorageState;

/** Per-mille device scale factor back to the fraction Playwright takes. */
const scaleFactor = (dprMilli: number): number => dprMilli / 1000;

/**
 * Closes the browser inside the absolute unit deadline.
 *
 * The close is funded by the reserve the collection view held back, so under the contract it has a
 * full lifecycle allowance without the unit ever exceeding its budget — `min(lifecycle cap, what
 * is left of the whole unit)`, and no grace period outside it. If the reserve itself was somehow
 * overrun there is no time to give, and a close that cannot be bounded is refused rather than
 * awaited indefinitely.
 *
 * Exported so the teardown path is testable with an injected browser: it is the one place a run
 * decides how long it is willing to wait for the process it started.
 */
export async function closeBrowserWithinDeadline(
  browser: { close: () => Promise<void> },
  absolute: Deadline,
): Promise<void> {
  await bounded(() => browser.close(), "BROWSER_CRASHED", {}, LIFECYCLE_TIMEOUT_MS, absolute);
}

export async function collectRunUnit(options: DriverOptions): Promise<CollectionResult> {
  const { manifest, schedule, baseUrl } = options;
  const probe = manifest.target.preparedState.probe;
  const expected = manifest.target.preparedState.expectedDigest;
  const probeTimeoutMs = manifest.target.timeoutMs;

  const checkCancelled = (): void => {
    if (options.cancelled()) throw new RunError("CANCELLED");
  };

  // One absolute budget for the whole unit, started before the first wait — readiness included —
  // and covering everything through final teardown. Collection sees everything except the final
  // close allowance, so it runs out of time while the browser can still be shut down inside the
  // same budget. Both come from one call so they cannot drift apart.
  const { absolute, collection } = createUnitDeadlines(manifest, schedule, options.now ?? Date.now);

  /**
   * What this wait may take: its own declared timeout, or whatever is left, whichever is smaller.
   * An already-spent budget is refused here rather than passed on as a zero-length timeout, which
   * a probe would otherwise report as an unreachable target.
   */
  const within = (ownMs: number, context: RunErrorContext = {}): number => {
    if (collection.expired()) throw new RunError(DEADLINE_EXHAUSTED_CODE, context);
    return Math.min(ownMs, collection.remaining());
  };

  /** Refuses the next step when the shared budget is gone, with the lifecycle code intact. */
  const checkDeadline = (context: RunErrorContext = {}): void => refuseIfExhausted(collection, context);

  /**
   * Re-maps a step failure that happened because the unit ran out of time.
   *
   * A step reports its own kind of failure — a timeout looks like a step failure, and inside auth
   * it would otherwise look like a credential problem. When the shared budget is what expired,
   * that is a lifecycle failure and must be reported as one (§7.4).
   */
  const asDeadlineFailure = (context: RunErrorContext): RunError | undefined =>
    collection.expired() ? new RunError(DEADLINE_EXHAUSTED_CODE, context) : undefined;

  // 1. Readiness, before anything else opens.
  await awaitReadiness(baseUrl, { ...manifest.target, timeoutMs: within(manifest.target.timeoutMs) });
  checkCancelled();

  // 2. Prepared state once before the unit begins.
  const observedDigest = await observeState(baseUrl, probe, { timeoutMs: within(probeTimeoutMs) });
  if (observedDigest !== expected) throw new RunError("PREPARED_STATE_MISMATCH");
  checkCancelled();

  // `storageState` is decoded once, before the browser opens: an absent or malformed declared
  // value must fail closed rather than yield a silently unauthenticated context. The decoded
  // value stays in memory and is applied to every fresh context below.
  let storageState: StorageState | undefined;
  if (manifest.auth !== undefined && manifest.auth.mode === "storageState") {
    storageState = decodeStorageState(options.secretValue(manifest.auth.storageStateEnvVar));
  }

  let browser: Browser;
  try {
    // The sandbox is on: the application under test is fully untrusted (§6.2 B2).
    //
    // Playwright's own signal handling is off. It defaults to closing the browser on SIGINT,
    // SIGTERM, and SIGHUP and exiting the process with 130, which would pre-empt §14.1's
    // contract that a signal before the commit exits **4** after WebRubric's own teardown. The
    // browser is still closed deterministically, by the teardown below.
    browser = await bounded(
      () =>
        chromium.launch({
          chromiumSandbox: true,
          handleSIGINT: false,
          handleSIGTERM: false,
          handleSIGHUP: false,
        }),
      "BROWSER_LAUNCH_FAILED",
      {},
      LIFECYCLE_TIMEOUT_MS,
      collection,
    );
  } catch (error) {
    // `bounded` already yields the fixed code; anything else is still translated, never forwarded.
    throw error instanceof RunError ? error : new RunError("BROWSER_LAUNCH_FAILED");
  }

  // The browser is up. From here every exit — success, finding, or crash — passes through the
  // teardown below, and neither half may hide the other.
  let outcome: { readonly result: CollectionResult } | { readonly error: unknown };
  try {
    const fingerprint = environmentFingerprint(manifest, {
      name: browser.browserType().name(),
      version: browser.version(),
    } satisfies BrowserIdentity);

    // Collection has begun: the browser is up and no commit can have happened yet.
    lifecyclePhase("COLLECTING");

    for (const sample of schedule.samples) {
      checkCancelled();
      const context = { journeyId: sample.journeyId, viewportName: sample.viewportName };

      // 3. Before every sample.
      const beforeSample = await observeState(baseUrl, probe, { timeoutMs: within(probeTimeoutMs, context) });
      if (beforeSample !== expected) throw new RunError("PREPARED_STATE_MISMATCH", context);

      const viewport = manifest.environment.viewports.find((entry) => entry.name === sample.viewportName);
      if (viewport === undefined) throw new RunError("STEP_FAILED", context);

      const browserContext: BrowserContext = await bounded(
        () =>
          browser.newContext({
            locale: manifest.environment.locale,
            timezoneId: manifest.environment.timezoneId,
            colorScheme: manifest.environment.colorScheme,
            reducedMotion: manifest.environment.reducedMotion,
            forcedColors: manifest.environment.forcedColors,
            viewport: { width: viewport.width, height: viewport.height },
            deviceScaleFactor: scaleFactor(viewport.dprMilli),
            // §12.1: not optional in the scored lane — service-worker-handled requests cannot be
            // intercepted, so allowing them would make byte accounting depend on facts the API
            // does not expose.
            serviceWorkers: "block",
            // Applied to **every** sample's fresh context, never once to a context that is then
            // discarded (§7.1). Still cold: storage state is authentication, not cache.
            ...(storageState === undefined
              ? {}
              : { storageState: toPlaywrightStorageState(storageState) }),
          }),
        "BROWSER_CRASHED",
        context,
        LIFECYCLE_TIMEOUT_MS,
        collection,
      );

      // The body's outcome and the context teardown are captured separately: teardown must not be
      // swallowed, and must not mask a real finding from the journey.
      let failure: { readonly error: unknown } | undefined;
      try {
        const page = await bounded(
          () => browserContext.newPage(),
          "BROWSER_CRASHED",
          context,
          LIFECYCLE_TIMEOUT_MS,
          collection,
        );
        if (manifest.environment.fixedClock !== null) {
          const fixedClock = new Date(manifest.environment.fixedClock);
          await bounded(
            () => page.clock.setFixedTime(fixedClock),
            "BROWSER_CRASHED",
            context,
            LIFECYCLE_TIMEOUT_MS,
            collection,
          );
        }

        // One factory, shared with every test that drives `executeStep`, so the clamp cannot be
        // wired differently here than it is exercised there.
        const scope = createStepContext(
          { page, baseUrl, secretValue: options.secretValue, context },
          collection,
        );

        // 4. Auth inside this sample's fresh context, before the journey body. `form` drives
        //    its declarative steps here; `storageState` was already applied when the context was
        //    created above. Both are authentication, so both take the post-auth probe.
        if (manifest.auth !== undefined && manifest.auth.mode === "form") {
          let ordinal = 0;
          for (const step of manifest.auth.steps) {
            ordinal += 1;
            // Outside the catch below: a spent budget is a lifecycle failure, and must not be
            // reported as a credential problem.
            checkDeadline(context);
            try {
              await executeStep(scope, step, ordinal);
            } catch (error) {
              const exhausted = asDeadlineFailure(context);
              if (exhausted !== undefined) throw exhausted;
              throw error instanceof RunError && error.code === "CROSS_ORIGIN_REDIRECT"
                ? error
                : new RunError("AUTH_FAILED", context);
            }
          }
        }

        // 5. After auth, before the journey body — for every configured mode. Auth declares
        //    `stateEffect: "none"`, so authentication that moved projected state aborts here
        //    without finalizing (§7.1).
        if (manifest.auth !== undefined && manifest.auth.mode !== "none") {
          const afterAuth = await observeState(baseUrl, probe, { timeoutMs: within(probeTimeoutMs, context) });
          if (afterAuth !== expected) throw new RunError("PREPARED_STATE_MISMATCH", context);
        }

        const journey = manifest.journeys.find((entry) => entry.id === sample.journeyId);
        if (journey === undefined) throw new RunError("STEP_FAILED", context);

        let ordinal = 0;
        for (const step of journey.steps) {
          checkCancelled();
          checkDeadline(context);
          ordinal += 1;
          try {
            await executeStep(scope, step, ordinal);
          } catch (error) {
            const exhausted = asDeadlineFailure(context);
            if (exhausted !== undefined) throw exhausted;
            throw error;
          }
        }
      } catch (error) {
        failure = { error };
      }

      // A context that will not close leaves the browser in a state WebRubric cannot assert, so
      // the isolation every later sample depends on is no longer evidence. Reported only when the
      // journey itself succeeded: an original finding always wins.
      try {
        // Draws from the shared budget like every other collection wait. If it is spent, closing
        // the browser below tears this context down anyway, so nothing leaks.
        await bounded(
          () => browserContext.close(),
          "BROWSER_CRASHED",
          context,
          LIFECYCLE_TIMEOUT_MS,
          collection,
        );
      } catch (error) {
        failure ??= { error };
      }
      if (failure !== undefined) throw failure.error;

      // 6. After every non-mutating sample. The single trailing `may-mutate` sample has no
      //    post-check: we do not own the state it produces.
      if (sample.stateEffect === "none") {
        const afterSample = await observeState(baseUrl, probe, { timeoutMs: within(probeTimeoutMs, context) });
        if (afterSample !== expected) throw new RunError("PREPARED_STATE_MISMATCH", context);
      }
    }

    outcome = { result: { observedDigest, fingerprint, samples: schedule.samples } };
  } catch (error) {
    outcome = { error };
  }

  // Final teardown. Every probe has already been taken, so a failure here cannot invalidate what
  // was observed — but it does mean an untrusted browser outlived the run, and finalizing a unit
  // on that basis would assert a clean environment we cannot demonstrate. Fail closed, without
  // overwriting a finding the collection already produced.
  try {
    await closeBrowserWithinDeadline(browser, absolute);
  } catch (error) {
    if ("result" in outcome) outcome = { error };
  }

  if ("error" in outcome) throw outcome.error;
  return outcome.result;
}
