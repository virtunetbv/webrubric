import type { Deadline } from "./deadline.js";
import { RunError, type RunErrorCode, type RunErrorContext } from "./errors.js";

/**
 * Bounded browser-lifecycle operations — plan §7.4, §14.1.
 *
 * Opening a context, opening a page, installing the fixed clock, and closing either one are all
 * calls into an external browser process driven by an untrusted application. Each can fail, and
 * each can simply never settle — a renderer that stops responding leaves the driver awaiting a
 * promise no timeout of Playwright's own covers.
 *
 * Unbounded, those paths hang forever. Untranslated, they escape `src/run/` as raw Playwright
 * errors, and the entrypoint's last-resort handler reports them as `INTERNAL_ERROR` at exit 6 —
 * claiming a WebRubric defect for what is an environmental failure that §7.4 assigns to exit 4.
 *
 * Every such call therefore goes through `bounded`, which guarantees exactly one of: the value, or
 * a `RunError` carrying a caller-chosen fixed code. The underlying rejection is never read,
 * stringified, or attached — no browser-supplied byte survives this frame.
 */

/**
 * The ceiling for a single browser lifecycle operation.
 *
 * A fixed internal constant, like the per-step default: no manifest field declares it, and
 * inventing one would change the S1 contract. It is deliberately far above any healthy
 * open-or-close — this bound exists to convert "never" into a finding, not to police latency.
 */
export const LIFECYCLE_TIMEOUT_MS = 30_000;

/**
 * Whole-unit budget exhaustion is reported with the lifecycle code.
 *
 * Deliberately not a new vocabulary entry: §7.4 already classes a collection that could not be
 * completed as an exit-4 lifecycle failure, and an operator learns nothing actionable from
 * distinguishing "this browser call hung" from "the unit ran out of time to make this call". An
 * operation that exhausts *its own* declared timeout still reports its own specific code.
 */
export const DEADLINE_EXHAUSTED_CODE = "BROWSER_CRASHED" satisfies RunErrorCode;

export async function bounded<T>(
  operation: () => Promise<T>,
  code: RunErrorCode,
  context: RunErrorContext = {},
  timeoutMs: number = LIFECYCLE_TIMEOUT_MS,
  deadline?: Deadline,
): Promise<T> {
  // The budget is already gone: refuse before starting rather than beginning work that cannot be
  // allowed to finish.
  if (deadline !== undefined && deadline.expired()) {
    throw new RunError(DEADLINE_EXHAUSTED_CODE, context);
  }

  // Whichever runs out first wins, and the shared budget is never reset to a fresh full value.
  const effectiveMs =
    deadline === undefined ? timeoutMs : Math.min(timeoutMs, deadline.remaining());
  // The rejection is replaced here rather than inspected, so the underlying value is unreachable
  // from this point on. `Promise.race` subscribes to this promise even when the deadline wins, so
  // an operation that fails after being abandoned stays handled.
  const attempt = operation().catch(() => {
    throw new RunError(code, context);
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      // Which budget ran out decides the code: the shared one if it is now spent, this
      // operation's own otherwise.
      const exhausted = deadline !== undefined && deadline.expired();
      reject(new RunError(exhausted ? DEADLINE_EXHAUSTED_CODE : code, context));
    }, effectiveMs);
    // The bound must not by itself hold the process open once collection is over.
    timer.unref?.();
  });

  try {
    return await Promise.race([attempt, cap]);
  } finally {
    clearTimeout(timer);
  }
}
