import { appendFileSync, existsSync } from "node:fs";

/**
 * A deterministic test seam for the §14.1 signal contract.
 *
 * The cancellation cases — a signal before the commit, a second signal *during teardown*, and a
 * signal *after* the commit — are only meaningful if the signal provably lands inside the window
 * being tested. Timing alone cannot prove that, so the run announces the phase it has entered and
 * can be held at a named point until the test releases it.
 *
 * **This seam is inert unless its environment variables are set.** It writes nothing, waits for
 * nothing, and changes no decision: it only reports where execution already is. Nothing here is a
 * bypass — no branch, timeout, exit code, or artifact depends on it — and
 * `test/run-boundary.test.ts` asserts the inert default.
 */

export type LifecyclePhase = "COLLECTING" | "TEARDOWN" | "COMMITTED";

export type GateName = "WEBRUBRIC_TEST_TEARDOWN_GATE" | "WEBRUBRIC_TEST_POSTCOMMIT_GATE";

type Env = Readonly<Record<string, string | undefined>>;

/** Appends one line naming the phase, when a marker file is configured. */
export function lifecyclePhase(phase: LifecyclePhase, env: Env = process.env): void {
  const marker = env["WEBRUBRIC_TEST_LIFECYCLE"];
  if (marker === undefined || marker === "") return;
  try {
    appendFileSync(marker, `${phase}\n`);
  } catch {
    // A seam must never be able to affect the run it observes.
  }
}

/** Bounded so a forgotten gate cannot hang a run indefinitely. */
const GATE_TIMEOUT_MS = 30_000;
const GATE_POLL_MS = 20;

/**
 * Waits at a named point until the configured file appears, or the bound elapses. Returns at once
 * when the gate is not configured, which is every non-test run.
 */
export async function waitForGate(name: GateName, env: Env = process.env): Promise<void> {
  const gate = env[name];
  if (gate === undefined || gate === "") return;
  const deadline = Date.now() + GATE_TIMEOUT_MS;
  while (!existsSync(gate)) {
    if (Date.now() >= deadline) return;
    await new Promise((resolve) => setTimeout(resolve, GATE_POLL_MS));
  }
}
