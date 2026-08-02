import type { Manifest } from "../manifest/schema.js";
import type { SelectedSchedule } from "../manifest/schedule.js";
import { DEADLINE_EXHAUSTED_CODE, LIFECYCLE_TIMEOUT_MS } from "./bounded.js";
import { RunError, type RunErrorContext } from "./errors.js";

/**
 * The whole-unit deadline — plan §19.
 *
 * §19 requires every wait to have a declared or defaulted timeout: "readiness, prepared-state
 * probe, per-step, per-journey, **whole-unit**". The first four exist as declared manifest fields
 * or defaulted constants. This is the fifth.
 *
 * **The budget is derived, not invented.** No manifest field declares a whole-unit duration, and
 * adding one would change the frozen S1 contract. So the whole-unit budget is exactly the sum of
 * the individual waits the unit is contractually allowed to perform — readiness, every probe,
 * every browser lifecycle operation, and every auth and journey step across the *selected*
 * schedule. Nothing here introduces a new duration: change a declared `timeoutMs` and the budget
 * moves with it.
 *
 * **Why a sum, and why it still binds.** Per-operation timers alone let a unit take the sum of
 * every timer *plus* all the untimed work between them — page rendering, process startup, disk,
 * scheduler latency — with no ceiling at all. Making the sum an absolute deadline turns that open
 * multiple into a fixed bound: interstitial time now competes with the operations for one shared
 * budget instead of being free. Every operation is capped at `min(its own timeout, what is left)`,
 * so no operation ever restarts a full budget.
 *
 * **One deadline, two views.** The budget already contains exactly one final browser-close
 * allowance. Collection draws from a *view* of the absolute deadline that holds that allowance
 * back, so collection runs out of time while the close still has its allowance — the close is
 * funded from inside the same absolute budget rather than by a grace period bolted onto the end.
 * The bound on a whole unit is therefore the budget itself, with no "+ grace" term.
 */

/** The per-step default the driver applies to any step that declares no timeout of its own. */
export const DEFAULT_STEP_TIMEOUT_MS = 15_000;

/**
 * The slice of the absolute budget held back for the final `browser.close()`.
 *
 * Exactly the one final-close allowance `unitBudgetMs` already includes, so reserving it takes
 * nothing the unit was not going to spend there anyway. Per-sample context closes get no reserve:
 * they are collection work, and closing the browser tears down any context they leave open.
 */
export const FINAL_CLOSE_RESERVE_MS = LIFECYCLE_TIMEOUT_MS;

export interface Deadline {
  /** Milliseconds left, never negative. */
  remaining(): number;
  expired(): boolean;
  /** The whole budget, for evidence and tests. */
  readonly budgetMs: number;
}

export function createDeadline(budgetMs: number, now: () => number = Date.now): Deadline {
  const startedAt = now();
  const remaining = (): number => Math.max(0, budgetMs - (now() - startedAt));
  return { remaining, expired: () => remaining() <= 0, budgetMs };
}

/**
 * The collection view of an absolute unit deadline: everything except the final-close reserve.
 *
 * Collection expires one whole close allowance before the unit does. Nothing collection runs can
 * therefore consume the time the browser needs to shut down, which is what makes the single
 * absolute deadline cover teardown as well.
 */
export function collectionBudget(absolute: Deadline): Deadline {
  const remaining = (): number => Math.max(0, absolute.remaining() - FINAL_CLOSE_RESERVE_MS);
  return {
    remaining,
    expired: () => remaining() <= 0,
    budgetMs: Math.max(0, absolute.budgetMs - FINAL_CLOSE_RESERVE_MS),
  };
}

/** The two views of one unit deadline: the whole budget, and collection's share of it. */
export interface UnitDeadlines {
  /** Starts before readiness, ends after final teardown. Bounds the unit. */
  readonly absolute: Deadline;
  /** The absolute budget minus the final-close reserve. Bounds everything before teardown. */
  readonly collection: Deadline;
}

/**
 * Derives both views a run unit needs, together.
 *
 * They are produced by one call so they cannot be wired apart: handing collection the *absolute*
 * budget would let it spend the reserve the browser close depends on, and that mistake is a single
 * edit away whenever the two are built separately.
 */
export function createUnitDeadlines(
  manifest: Manifest,
  schedule: SelectedSchedule,
  now: () => number = Date.now,
): UnitDeadlines {
  const absolute = createDeadline(unitBudgetMs(manifest, schedule), now);
  return { absolute, collection: collectionBudget(absolute) };
}

/**
 * The guard the driver applies before every step, probe, and lifecycle wait.
 *
 * A spent budget is a whole-unit failure, so it is refused here with the lifecycle code rather
 * than allowed to start work that would surface as a step or credential problem instead.
 */
export function refuseIfExhausted(collection: Deadline, context: RunErrorContext = {}): void {
  if (collection.expired()) throw new RunError(DEADLINE_EXHAUSTED_CODE, context);
}

/**
 * A step's own declared timeout, or the per-step default when it declares none.
 *
 * Only `waitForSelector` and `waitForResponseIdle` declare one; every other step is driven at the
 * per-step default. The `in` test is what keeps this honest against the step union — a new step
 * kind that declares a timeout is picked up automatically, and one that does not still counts.
 */
function stepBudgetMs(step: { readonly kind: string }): number {
  return "timeoutMs" in step && typeof step.timeoutMs === "number"
    ? step.timeoutMs
    : DEFAULT_STEP_TIMEOUT_MS;
}

function stepsBudgetMs(steps: readonly { readonly kind: string }[]): number {
  return steps.reduce((total, step) => total + stepBudgetMs(step), 0);
}

/**
 * The absolute budget for one run unit, summed over the schedule that will actually execute.
 *
 * Every term corresponds to a wait the driver really performs, in the order it performs it. A
 * sample that is not selected contributes nothing, so the budget tracks the selected mode rather
 * than the whole manifest.
 */
export function unitBudgetMs(manifest: Manifest, schedule: SelectedSchedule): number {
  const probeMs = manifest.target.timeoutMs;
  const auth = manifest.auth;

  // Before the browser: readiness, then the prepared-state probe, then the launch.
  let total = probeMs + probeMs + LIFECYCLE_TIMEOUT_MS;

  // Auth repeats inside every sample's fresh context (§7.1), so it is counted per sample.
  const authStepsMs = auth !== undefined && auth.mode === "form" ? stepsBudgetMs(auth.steps) : 0;
  const authProbeMs = auth !== undefined && auth.mode !== "none" ? probeMs : 0;
  // A context and a page per sample, plus the fixed clock when one is declared.
  const perSampleLifecycleMs =
    LIFECYCLE_TIMEOUT_MS * (manifest.environment.fixedClock === null ? 2 : 3) + LIFECYCLE_TIMEOUT_MS;

  for (const sample of schedule.samples) {
    const journey = manifest.journeys.find((entry) => entry.id === sample.journeyId);
    total += probeMs; // before the sample
    total += perSampleLifecycleMs; // context, page, optional clock, context close
    total += authStepsMs + authProbeMs;
    total += journey === undefined ? 0 : stepsBudgetMs(journey.steps);
    if (sample.stateEffect === "none") total += probeMs; // after the sample
  }

  // Final browser teardown.
  return total + LIFECYCLE_TIMEOUT_MS;
}
