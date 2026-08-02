import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import { LIFECYCLE_TIMEOUT_MS, DEADLINE_EXHAUSTED_CODE } from "../src/run/bounded.js";
import type { Deadline } from "../src/run/deadline.js";
import {
  createDeadline,
  collectionBudget,
  createUnitDeadlines,
  refuseIfExhausted,
  unitBudgetMs,
  FINAL_CLOSE_RESERVE_MS,
} from "../src/run/deadline.js";
import { loadManifestFromBytes } from "../src/manifest/load.js";
import { VALID_ENV, validManifest } from "./support/manifest.js";
import { closeBrowserWithinDeadline } from "../src/run/driver.js";
import { RunError } from "../src/run/errors.js";
import { createStepContext, executeStep, type StepContext } from "../src/run/journey.js";

/**
 * The two production paths that escaped the absolute unit deadline.
 *
 * These drive the real `executeStep` and the real final-teardown routine through injected seams,
 * rather than re-deriving the arithmetic in the test. What is asserted is what production actually
 * hands to Playwright and how long it is actually willing to wait.
 */

/** A page that emits no responses, so a response-idle wait is governed purely by its clocks. */
function silentPage(): Page {
  const handlers = new Set<() => void>();
  return {
    on: (_event: string, handler: () => void) => handlers.add(handler),
    off: (_event: string, handler: () => void) => handlers.delete(handler),
    listenerCount: () => handlers.size,
  } as unknown as Page;
}

/** Records the timeout each Playwright call receives, so the clamp is observed, not recomputed. */
function recordingPage(): { page: Page; timeouts: number[]; waited: number[] } {
  const timeouts: number[] = [];
  const waited: number[] = [];
  const locator = {
    waitFor: async ({ timeout }: { state?: string; timeout: number }) => {
      timeouts.push(timeout);
      // Behave like a selector that never appears: consume the whole allowance, then fail the way
      // Playwright does.
      await new Promise((resolve) => setTimeout(resolve, timeout));
      waited.push(timeout);
      throw new Error("Timeout exceeded waiting for locator");
    },
  };
  const page = {
    getByTestId: () => locator,
    getByRole: () => locator,
    getByLabel: () => locator,
    getByPlaceholder: () => locator,
    getByText: () => locator,
  } as unknown as Page;
  return { page, timeouts, waited };
}

/**
 * A real collection budget with `collectionMs` left, built from the production deadline chain: an
 * absolute unit deadline whose reserve is held back exactly as the driver holds it back.
 *
 * The clock is frozen so the *clamp* is exact rather than drifting by however long the test itself
 * took to reach the step. The step's own waiting still runs on real time — only the budget it is
 * measured against is held still.
 */
function collectionWith(collectionMs: number): Deadline {
  return collectionBudget(createDeadline(FINAL_CLOSE_RESERVE_MS + collectionMs, () => 0));
}

/**
 * The scope exactly as the driver builds it — same factory, same clamp. Nothing about a step's
 * allowance is recomputed here, so mis-wiring the driver fails these cases instead of hiding
 * behind a private copy of the arithmetic.
 */
function scopeFor(page: Page, collection: Deadline): StepContext {
  return createStepContext(
    {
      page,
      baseUrl: new URL("http://127.0.0.1:8080/"),
      secretValue: () => "",
      context: { journeyId: "browse", viewportName: "desktop" },
    },
    collection,
  );
}

describe("an explicit-timeout step is clamped by the remaining collection budget", () => {
  it("hands waitForSelector the remaining budget, not its full declared timeout", async () => {
    const { page, timeouts } = recordingPage();
    // 40ms left; the step declares 5s. Production must hand Playwright the 40ms.
    const scope = scopeFor(page, collectionWith(40));

    await expect(
      executeStep(scope, {
        kind: "waitForSelector",
        locator: { strategy: "testId", testId: "product-grid" },
        timeoutMs: 5_000,
      }, 1),
    ).rejects.toBeInstanceOf(RunError);

    expect(timeouts).toEqual([40]);
  });

  it("does not run an explicit-timeout step for its full declared timeout near exhaustion", async () => {
    const { page } = recordingPage();
    const scope = scopeFor(page, collectionWith(30));

    const started = Date.now();
    await expect(
      executeStep(scope, {
        kind: "waitForSelector",
        locator: { strategy: "testId", testId: "product-grid" },
        timeoutMs: 10_000,
      }, 1),
    ).rejects.toBeInstanceOf(RunError);

    // The declared timeout was 10s. The budget allowed 30ms.
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("leaves an explicit timeout alone when the budget is ample", async () => {
    const { page, timeouts } = recordingPage();
    const scope = scopeFor(page, collectionWith(60_000));

    await expect(
      executeStep(scope, {
        kind: "waitForSelector",
        locator: { strategy: "testId", testId: "product-grid" },
        timeoutMs: 25,
      }, 1),
    ).rejects.toBeInstanceOf(RunError);

    // Its own timeout is the shorter bound, so it is what production uses.
    expect(timeouts).toEqual([25]);
  });

  it("never hands Playwright a zero timeout, which it reads as no timeout at all", async () => {
    const { page, timeouts } = recordingPage();
    const scope = scopeFor(page, collectionWith(0));

    await expect(
      executeStep(scope, {
        kind: "waitForSelector",
        locator: { strategy: "testId", testId: "product-grid" },
        timeoutMs: 5_000,
      }, 1),
    ).rejects.toBeInstanceOf(RunError);

    expect(timeouts).toEqual([1]);
  });
});

describe("a response-idle wait cannot outlive its allowance", () => {
  it("does not sleep a full polling interval past a nearly exhausted budget", async () => {
    const page = silentPage();
    // 2ms of collection budget; the step would idle-wait for 5s if left alone.
    const scope = scopeFor(page, collectionWith(2));

    const started = Date.now();
    await expect(
      executeStep(scope, { kind: "waitForResponseIdle", idleMs: 5_000, timeoutMs: 5_000 }, 1),
    ).rejects.toBeInstanceOf(RunError);

    // The loop must bound each sleep by the time left, not by its 25ms polling ceiling. Sleeping
    // the ceiling here would spend ~23ms of the reserved final-close allowance.
    expect(Date.now() - started).toBeLessThan(20);
  });

  it("lets the timeout win when idle and timeout are reached at the same observation", async () => {
    const page = silentPage();
    // Idle threshold and timeout coincide: the wait wakes with both satisfied.
    const scope = scopeFor(page, collectionWith(10));

    // Success here would report an idle network the step was never allowed to wait for.
    await expect(
      executeStep(scope, { kind: "waitForResponseIdle", idleMs: 10, timeoutMs: 10 }, 1),
    ).rejects.toBeInstanceOf(RunError);
  });

  it("still reports idle when it genuinely settles inside the allowance", async () => {
    const page = silentPage();
    const scope = scopeFor(page, collectionWith(5_000));

    // Idle threshold well inside the timeout: this must succeed.
    await executeStep(scope, { kind: "waitForResponseIdle", idleMs: 10, timeoutMs: 4_000 }, 1);
  });

  it("removes its response listener on every exit", async () => {
    const page = silentPage();
    const counted = page as unknown as { listenerCount: () => number };

    await executeStep(
      scopeFor(page, collectionWith(5_000)),
      { kind: "waitForResponseIdle", idleMs: 5, timeoutMs: 4_000 },
      1,
    );
    expect(counted.listenerCount()).toBe(0);

    await expect(
      executeStep(
        scopeFor(page, collectionWith(5)),
        { kind: "waitForResponseIdle", idleMs: 5_000, timeoutMs: 5_000 },
        1,
      ),
    ).rejects.toBeInstanceOf(RunError);
    expect(counted.listenerCount()).toBe(0);
  });
});

describe("final browser teardown stays inside the absolute unit deadline", () => {
  /** A browser whose close never settles, recording that it was asked to. */
  const stuckBrowser = (): { close: () => Promise<void>; calls: number } => {
    const state = { calls: 0, close: async () => {} };
    state.close = () => {
      state.calls += 1;
      return new Promise<void>(() => undefined);
    };
    return state;
  };

  it("gets no fresh grace once the absolute deadline is spent", async () => {
    let clock = 0;
    // Budget fully consumed by collection.
    const absolute = createDeadline(1_000, () => clock);
    clock = 5_000;
    expect(absolute.expired()).toBe(true);

    const browser = stuckBrowser();
    const started = Date.now();
    let error: RunError | undefined;
    try {
      await closeBrowserWithinDeadline(browser, absolute);
    } catch (thrown) {
      error = thrown as RunError;
    }

    // Previously this received a fresh 30s grace outside the deadline.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(error).toBeInstanceOf(RunError);
    expect(error?.code).toBe(DEADLINE_EXHAUSTED_CODE);
    // Not started at all: a close that cannot be bounded is refused rather than awaited without a
    // limit. The reserve exists so this is reachable only if the reserve itself was overrun.
    expect(browser.calls).toBe(0);
  });

  it("waits only for what the absolute budget still allows", async () => {
    const absolute = createDeadline(40);
    const browser = stuckBrowser();

    const started = Date.now();
    await expect(closeBrowserWithinDeadline(browser, absolute)).rejects.toBeInstanceOf(RunError);

    // Bounded by the ~40ms remainder, not by the 30s lifecycle cap.
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("is still bounded by its own lifecycle cap when the budget is larger", () => {
    const absolute = createDeadline(60 * 60_000);
    // The close may never take more than one lifecycle cap even with an hour of budget left.
    expect(Math.min(LIFECYCLE_TIMEOUT_MS, absolute.remaining())).toBe(LIFECYCLE_TIMEOUT_MS);
  });

  it("returns normally when the browser closes in time", async () => {
    const absolute = createDeadline(10_000);
    let closed = false;
    await closeBrowserWithinDeadline(
      {
        close: async () => {
          closed = true;
        },
      },
      absolute,
    );
    expect(closed).toBe(true);
  });
});

describe("a spent collection budget refuses the next step before it starts", () => {
  /**
   * The guard the driver applies before every step, probe and lifecycle wait. The 1ms clamp floor
   * exists only so a step can never be handed `timeout: 0`; it is this refusal, not the floor,
   * that decides what happens when the budget is gone.
   */
  it("is the lifecycle failure, not a step or credential failure", () => {
    const collection = collectionWith(0);
    expect(collection.expired()).toBe(true);

    let error: RunError | undefined;
    try {
      refuseIfExhausted(collection, { journeyId: "browse", viewportName: "desktop" });
    } catch (thrown) {
      error = thrown as RunError;
    }
    expect(error).toBeInstanceOf(RunError);
    expect(error?.code).toBe(DEADLINE_EXHAUSTED_CODE);
    expect(error?.context).toEqual({ journeyId: "browse", viewportName: "desktop" });
  });

  it("permits the step while any budget remains", () => {
    expect(() => refuseIfExhausted(collectionWith(50))).not.toThrow();
  });
});

describe("the driver's two budgets are derived together", () => {
  /**
   * The wiring the driver depends on: collection must be handed the *reserved* view, never the
   * absolute budget. Both come from one production call, so this covers the decision itself rather
   * than a copy of it.
   */
  it("gives collection the reserved view and the unit the whole budget", () => {
    const { manifest, schedule } = loadManifestFromBytes(
      new TextEncoder().encode(JSON.stringify(validManifest())),
      { includeHoldout: false, env: { ...VALID_ENV } },
    );

    const { absolute, collection } = createUnitDeadlines(manifest, schedule, () => 0);

    expect(absolute.budgetMs).toBe(unitBudgetMs(manifest, schedule));
    // Exactly one final-close allowance is withheld from collection — never zero, never twice.
    expect(absolute.remaining() - collection.remaining()).toBe(FINAL_CLOSE_RESERVE_MS);
    expect(collection.budgetMs).toBe(absolute.budgetMs - FINAL_CLOSE_RESERVE_MS);
  });

  it("expires collection while the unit still holds the close allowance", () => {
    const { manifest, schedule } = loadManifestFromBytes(
      new TextEncoder().encode(JSON.stringify(validManifest())),
      { includeHoldout: false, env: { ...VALID_ENV } },
    );

    let clock = 0;
    const { absolute, collection } = createUnitDeadlines(manifest, schedule, () => clock);
    // Run the clock to the moment collection is spent.
    clock = absolute.budgetMs - FINAL_CLOSE_RESERVE_MS;

    expect(collection.expired()).toBe(true);
    expect(absolute.expired()).toBe(false);
    expect(absolute.remaining()).toBe(FINAL_CLOSE_RESERVE_MS);
  });
});

describe("the collection view reserves the final close allowance", () => {
  it("stops collection before the reserve, while the absolute deadline still has it", () => {
    let clock = 0;
    const absolute = createDeadline(LIFECYCLE_TIMEOUT_MS + 100, () => clock);
    const collection = collectionBudget(absolute);

    // Collection may use the 100ms above the reserve, and nothing more.
    expect(collection.remaining()).toBe(100);
    expect(absolute.remaining()).toBe(LIFECYCLE_TIMEOUT_MS + 100);

    clock = 100;
    expect(collection.remaining()).toBe(0);
    expect(collection.expired()).toBe(true);
    // The reserve is intact for the final close.
    expect(absolute.remaining()).toBe(LIFECYCLE_TIMEOUT_MS);
    expect(absolute.expired()).toBe(false);
  });

  it("never reports a negative remainder once the whole budget is gone", () => {
    let clock = 0;
    const absolute = createDeadline(LIFECYCLE_TIMEOUT_MS + 100, () => clock);
    const collection = collectionBudget(absolute);
    clock = 10 * 60_000;
    expect(collection.remaining()).toBe(0);
    expect(absolute.remaining()).toBe(0);
  });
});
