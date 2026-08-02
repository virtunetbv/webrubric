import type { Locator, Page, Response } from "playwright";
import type { AuthStep, JourneyStep } from "../manifest/schema.js";
import { resolveSameOrigin } from "../manifest/url.js";
import { DEFAULT_STEP_TIMEOUT_MS, type Deadline } from "./deadline.js";
import { RunError, type RunErrorContext } from "./errors.js";

/**
 * The declarative step interpreter — plan §13.
 *
 * Steps are data. This executes exactly the published step vocabulary and nothing more: it
 * evaluates no assertion, derives no dimension, and produces no verdict. Assertion evaluation is
 * S4's, and `run` collects rather than judges (§6.1).
 *
 * Every WebRubric-directed navigation is followed by a **post-hoc** redirect-chain inspection
 * (§12.4): Playwright follows redirects internally, so the chain is walked through
 * `redirectedFrom()` after the navigation resolves. This is detection, not prevention — stating
 * that plainly is better than implying containment we do not have. Subresources the application
 * itself loads are not origin-constrained, and nothing here adds `page.route()`.
 */

export interface StepContext {
  readonly page: Page;
  readonly baseUrl: URL;
  /** Resolves a declared secret reference to its runtime value. Values never leave this call. */
  readonly secretValue: (envVar: string) => string;
  readonly context: RunErrorContext;
  /** The per-step default, already clamped to the remaining collection budget. */
  readonly defaultTimeoutMs: number;
  /**
   * Clamps a step's **own declared** timeout to what the collection budget still allows.
   *
   * `waitForSelector` and `waitForResponseIdle` are the only steps that declare a timeout, and
   * using it raw let a step near the end of the unit run for its full declared duration — right
   * past a nearly exhausted deadline. Every step timeout, declared or defaulted, passes through a
   * clamp at the moment the step starts.
   */
  readonly stepTimeoutMs: (ownMs: number) => number;
}

/**
 * Builds a step scope, and with it the **single** definition of what a step is allowed to take.
 *
 * The driver calls this; so does every test that drives `executeStep`. That is the point: when the
 * clamp is re-derived at the call site instead, wiring it wrongly — or removing it — changes real
 * behaviour without failing anything, because the test carries its own copy of the arithmetic.
 *
 * Both the per-step default and every declared `timeoutMs` resolve through here, against the
 * collection budget as it stands when the step starts. The 1ms floor is deliberate: Playwright
 * reads `timeout: 0` as *no timeout at all*, so a fully spent budget must not silently unbound a
 * step. Reaching that floor means the budget is gone, and the driver refuses the step before it
 * starts (see `refuseIfExhausted`).
 */
export function createStepContext(
  base: Omit<StepContext, "defaultTimeoutMs" | "stepTimeoutMs">,
  collection: Deadline,
): StepContext {
  const stepTimeoutMs = (ownMs: number): number =>
    Math.max(1, Math.min(ownMs, collection.remaining()));
  return {
    ...base,
    get defaultTimeoutMs(): number {
      return stepTimeoutMs(DEFAULT_STEP_TIMEOUT_MS);
    },
    stepTimeoutMs,
  };
}

/** Asserts every hop of a completed navigation stayed on the base origin (§12.4). */
export function assertSameOriginChain(
  response: Response | null,
  baseUrl: URL,
  context: RunErrorContext,
): void {
  // The chain lives on the request: each one records the request it was redirected from, so
  // walking `redirectedFrom()` back from the final response visits every hop, final URL first.
  let request = response?.request() ?? null;
  const visited = new Set<unknown>();
  while (request !== null && !visited.has(request)) {
    visited.add(request);
    let origin: string;
    try {
      origin = new URL(request.url()).origin;
    } catch {
      throw new RunError("CROSS_ORIGIN_REDIRECT", context);
    }
    if (origin !== baseUrl.origin) throw new RunError("CROSS_ORIGIN_REDIRECT", context);
    request = request.redirectedFrom();
  }
}

function locate(page: Page, locator: JourneyStep extends never ? never : LocatorDeclaration): Locator {
  switch (locator.strategy) {
    case "role":
      // Playwright's role type is a closed union; the manifest grammar bounds it to a safe token.
      return page.getByRole(locator.role as Parameters<Page["getByRole"]>[0], { name: locator.name });
    case "label":
      return page.getByLabel(locator.text);
    case "placeholder":
      return page.getByPlaceholder(locator.text);
    case "text":
      return page.getByText(locator.text);
    case "testId":
      return page.getByTestId(locator.testId);
  }
}

type LocatorDeclaration = Extract<JourneyStep, { locator: unknown }>["locator"];

async function navigate(scope: StepContext, path: string): Promise<void> {
  const target = resolveSameOrigin(scope.baseUrl, path);
  if (target === null) throw new RunError("CROSS_ORIGIN_REDIRECT", scope.context);
  let response: Response | null;
  try {
    response = await scope.page.goto(target.href, { timeout: scope.defaultTimeoutMs });
  } catch {
    throw new RunError("NAVIGATION_FAILED", scope.context);
  }
  assertSameOriginChain(response, scope.baseUrl, scope.context);
}

/**
 * Executes one step. `snapshot` is a checkpoint marker: S2 records that the checkpoint was
 * reached; capturing measurements at it is S3's.
 */
export async function executeStep(
  scope: StepContext,
  step: JourneyStep | AuthStep,
  ordinal: number,
): Promise<void> {
  const context = { ...scope.context, stepOrdinal: ordinal };
  const withContext = { ...scope, context };
  try {
    switch (step.kind) {
      case "goto":
        await navigate(withContext, step.path);
        return;
      case "click":
        await locate(scope.page, step.locator).click({ timeout: scope.defaultTimeoutMs });
        return;
      case "fill": {
        const value =
          step.value.source === "literal" ? step.value.value : scope.secretValue(step.value.envVar);
        await locate(scope.page, step.locator).fill(value, { timeout: scope.defaultTimeoutMs });
        return;
      }
      case "press":
        await locate(scope.page, step.locator).press(step.key, { timeout: scope.defaultTimeoutMs });
        return;
      case "select": {
        const value =
          step.value.source === "literal" ? step.value.value : scope.secretValue(step.value.envVar);
        await locate(scope.page, step.locator).selectOption(value, { timeout: scope.defaultTimeoutMs });
        return;
      }
      case "check":
        await locate(scope.page, step.locator).check({ timeout: scope.defaultTimeoutMs });
        return;
      case "waitForUrl": {
        const target = resolveSameOrigin(scope.baseUrl, step.path);
        if (target === null) throw new RunError("CROSS_ORIGIN_REDIRECT", context);
        await scope.page.waitForURL(target.href, { timeout: scope.defaultTimeoutMs });
        // Whatever navigation satisfied the wait must have landed on the base origin.
        if (new URL(scope.page.url()).origin !== scope.baseUrl.origin) {
          throw new RunError("CROSS_ORIGIN_REDIRECT", context);
        }
        return;
      }
      case "waitForSelector":
        await locate(scope.page, step.locator).waitFor({
          state: "visible",
          timeout: scope.stepTimeoutMs(step.timeoutMs),
        });
        return;
      case "waitForResponseIdle":
        // The declared contract: no response completes for `idleMs`, giving up after `timeoutMs` —
        // or after whatever the collection budget still allows, whichever comes first.
        await waitForResponseIdle(scope.page, step.idleMs, scope.stepTimeoutMs(step.timeoutMs), context);
        return;
      case "scrollTo":
        await locate(scope.page, step.locator).scrollIntoViewIfNeeded({ timeout: scope.defaultTimeoutMs });
        return;
      case "reload": {
        let response: Response | null;
        try {
          response = await scope.page.reload({ timeout: scope.defaultTimeoutMs });
        } catch {
          throw new RunError("NAVIGATION_FAILED", context);
        }
        assertSameOriginChain(response, scope.baseUrl, context);
        return;
      }
      case "snapshot":
        // Checkpoint reached. S3 captures measurements here; S2 records only that it happened.
        return;
    }
  } catch (error) {
    // The raw Playwright error is discarded: only a fixed code and manifest ids leave (§14.1).
    if (error instanceof RunError) throw error;
    throw new RunError("STEP_FAILED", context);
  }
}

/**
 * How often the response-idle loop re-examines its thresholds when both are still far away. It is
 * a ceiling, never a floor: each sleep is also bounded by the time left on either threshold.
 */
const POLL_CEILING_MS = 25;

async function waitForResponseIdle(
  page: Page,
  idleMs: number,
  timeoutMs: number,
  context: RunErrorContext,
): Promise<void> {
  let last = Date.now();
  const onResponse = () => {
    last = Date.now();
  };
  page.on("response", onResponse);
  try {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      // Re-read the clock and both remainders every iteration: a response arriving mid-sleep moves
      // the idle threshold, and the timeout is fixed but approaching.
      const now = Date.now();
      const untilTimeout = deadline - now;
      const untilIdle = last + idleMs - now;

      // Timeout is adjudicated **first**. Waking with both thresholds crossed used to report an
      // idle network the step was never allowed to wait for — a success returned after its own
      // deadline had passed.
      if (untilTimeout <= 0) throw new RunError("STEP_FAILED", context);
      if (untilIdle <= 0) return;

      // Sleep no longer than the soonest thing that could change the answer. Polling at the
      // ceiling regardless would overshoot the timeout by up to a full interval, and that overshoot
      // comes out of the reserve the final browser close depends on (§19).
      await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_CEILING_MS, untilIdle, untilTimeout)));
    }
  } finally {
    page.off("response", onResponse);
  }
}
