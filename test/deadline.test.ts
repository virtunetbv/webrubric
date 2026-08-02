import { describe, expect, it } from "vitest";
import { bounded, DEADLINE_EXHAUSTED_CODE, LIFECYCLE_TIMEOUT_MS } from "../src/run/bounded.js";
import { createDeadline, unitBudgetMs, DEFAULT_STEP_TIMEOUT_MS } from "../src/run/deadline.js";
import { RunError } from "../src/run/errors.js";
import { loadManifestFromBytes } from "../src/manifest/load.js";
import { VALID_ENV, validManifest } from "./support/manifest.js";

/**
 * Blocker 2. Per-operation timers alone bound nothing: a unit made of many individually bounded
 * operations can run for their sum plus every untimed gap between them. §19 requires a whole-unit
 * timeout, so one absolute budget covers the entire collection and every operation draws from what
 * is left of it.
 *
 * The clock here is a variable, not the wall clock: "time passes" is an assignment, so these cases
 * are exact rather than approximately timed.
 */

const loaded = () =>
  loadManifestFromBytes(new TextEncoder().encode(JSON.stringify(validManifest())), {
    includeHoldout: false,
    env: { ...VALID_ENV },
  });

describe("the whole-unit budget is derived from the declared contract", () => {
  it("is the sum of the waits the selected schedule will actually perform", () => {
    const { manifest, schedule } = loaded();
    const probeMs = manifest.target.timeoutMs;

    // Recomputed independently from the manifest, term by term, rather than asserting a constant.
    const stepMs = (steps: readonly { kind: string }[]): number =>
      steps.reduce(
        (total, step) =>
          total +
          ("timeoutMs" in step && typeof step.timeoutMs === "number"
            ? step.timeoutMs
            : DEFAULT_STEP_TIMEOUT_MS),
        0,
      );

    const auth = manifest.auth;
    const authStepMs = auth !== undefined && auth.mode === "form" ? stepMs(auth.steps) : 0;
    const authProbeMs = auth !== undefined && auth.mode !== "none" ? probeMs : 0;
    const perSampleLifecycle =
      LIFECYCLE_TIMEOUT_MS * (manifest.environment.fixedClock === null ? 2 : 3) +
      LIFECYCLE_TIMEOUT_MS;

    let expected = probeMs + probeMs + LIFECYCLE_TIMEOUT_MS;
    for (const sample of schedule.samples) {
      const journey = manifest.journeys.find((entry) => entry.id === sample.journeyId);
      expected += probeMs + perSampleLifecycle + authStepMs + authProbeMs;
      expected += journey === undefined ? 0 : stepMs(journey.steps);
      if (sample.stateEffect === "none") expected += probeMs;
    }
    expected += LIFECYCLE_TIMEOUT_MS;

    expect(unitBudgetMs(manifest, schedule)).toBe(expected);
  });

  it("grows with the number of samples rather than restarting per sample", () => {
    const { manifest, schedule } = loaded();
    const full = unitBudgetMs(manifest, schedule);
    const single = unitBudgetMs(manifest, { ...schedule, samples: schedule.samples.slice(0, 1) });

    expect(schedule.samples.length).toBeGreaterThan(1);
    expect(full).toBeGreaterThan(single);
    // Every extra sample adds a bounded, identical increment — no sample gets a fresh whole budget.
    const perSample = (full - single) / (schedule.samples.length - 1);
    expect(Number.isFinite(perSample)).toBe(true);
    expect(perSample).toBeLessThan(full);
  });

  it("tracks a declared timeout instead of a constant of its own", () => {
    const base = validManifest() as { target: { timeoutMs: number } };
    const slower = structuredClone(base);
    slower.target.timeoutMs = base.target.timeoutMs * 2;

    const load = (m: unknown) =>
      loadManifestFromBytes(new TextEncoder().encode(JSON.stringify(m)), {
        includeHoldout: false,
        env: { ...VALID_ENV },
      });

    const a = load(base);
    const b = load(slower);
    expect(unitBudgetMs(b.manifest, b.schedule)).toBeGreaterThan(unitBudgetMs(a.manifest, a.schedule));
  });
});

describe("the absolute deadline binds across operations", () => {
  /** A controllable clock: nothing here waits on real time. */
  function fakeClock(): { now: () => number; advance: (ms: number) => void } {
    let value = 0;
    return { now: () => value, advance: (ms) => void (value += ms) };
  }

  it("refuses the operation that follows cumulative delays exceeding the budget", async () => {
    const clock = fakeClock();
    const deadline = createDeadline(100, clock.now);

    // Four operations, each far below the 60ms per-operation cap, none of which would ever trip a
    // per-operation timer. Together they consume more than the whole-unit budget.
    const ran: number[] = [];
    for (const step of [30, 30, 30, 30]) {
      await bounded(
        async () => {
          clock.advance(step);
          ran.push(step);
          return "ok";
        },
        "STEP_FAILED",
        {},
        60,
        deadline,
      );
    }
    expect(ran).toEqual([30, 30, 30, 30]);
    expect(deadline.remaining()).toBe(0);

    // The next operation is refused before it starts, with the lifecycle code.
    let error: RunError | undefined;
    try {
      await bounded(async () => "ok", "STEP_FAILED", { journeyId: "browse" }, 60, deadline);
    } catch (thrown) {
      error = thrown as RunError;
    }
    expect(error).toBeInstanceOf(RunError);
    expect(error?.code).toBe(DEADLINE_EXHAUSTED_CODE);
    expect(error?.context).toEqual({ journeyId: "browse" });
  });

  it("caps an operation at the remaining budget, not its own timeout", async () => {
    const deadline = createDeadline(25);
    const started = Date.now();

    // Its own cap is 30s; the budget allows 25ms. The budget must win.
    await expect(
      bounded(() => new Promise<never>(() => undefined), "STEP_FAILED", {}, 30_000, deadline),
    ).rejects.toBeInstanceOf(RunError);

    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("reports the operation's own code when its own timeout is the shorter bound", async () => {
    // Budget is ample; the operation's own 10ms cap is what expires.
    const deadline = createDeadline(60_000);
    let error: RunError | undefined;
    try {
      await bounded(() => new Promise<never>(() => undefined), "STEP_FAILED", {}, 10, deadline);
    } catch (thrown) {
      error = thrown as RunError;
    }
    expect(error?.code).toBe("STEP_FAILED");
  });

  it("leaves an operation unbounded by any shared budget when none is supplied", async () => {
    // The shared budget is optional; without one an operation is still bounded by its own value.
    let error: RunError | undefined;
    try {
      await bounded(() => new Promise<never>(() => undefined), "BROWSER_CRASHED", {}, 10);
    } catch (thrown) {
      error = thrown as RunError;
    }
    expect(error?.code).toBe("BROWSER_CRASHED");
  });

  it("reports remaining budget monotonically and never below zero", () => {
    const clock = fakeClock();
    const deadline = createDeadline(100, clock.now);
    expect(deadline.remaining()).toBe(100);
    clock.advance(40);
    expect(deadline.remaining()).toBe(60);
    clock.advance(40);
    expect(deadline.remaining()).toBe(20);
    clock.advance(1_000);
    expect(deadline.remaining()).toBe(0);
    expect(deadline.expired()).toBe(true);
  });
});
