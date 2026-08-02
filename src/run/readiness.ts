import { RunError } from "./errors.js";
import { directedGet } from "./fetch-boundary.js";

/**
 * Readiness — plan §12.4 and §19.
 *
 * A tool-issued poll of the declared readiness path against the runtime base URL. Every hop and
 * the final URL are origin-asserted before any body is read; the declared status is honoured
 * rather than assumed; and the whole wait is bounded, because §19 requires every wait to have a
 * declared or defaulted timeout.
 *
 * The body is never read: readiness is a status contract, so there is nothing to gain by
 * touching application bytes.
 */

export interface ReadinessTarget {
  readonly readinessPath: string;
  readonly expectStatus: number;
  readonly timeoutMs: number;
  readonly pollMs: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function awaitReadiness(baseUrl: URL, target: ReadinessTarget): Promise<void> {
  const deadline = Date.now() + target.timeoutMs;

  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new RunError("READINESS_TIMEOUT");

    try {
      const response = await directedGet(baseUrl, target.readinessPath, {
        // Bound each attempt by whatever is left of the overall window.
        timeoutMs: Math.min(remaining, target.timeoutMs),
        unreachableCode: "READINESS_TIMEOUT",
      });
      if (response.status === target.expectStatus) return;
    } catch (error) {
      // A cross-origin hop is fatal immediately: retrying would re-issue a request that already
      // left the origin boundary. Anything else is a transient not-ready condition until the
      // window closes.
      if (error instanceof RunError && error.code === "CROSS_ORIGIN_REDIRECT") throw error;
    }

    if (Date.now() + target.pollMs >= deadline) throw new RunError("READINESS_TIMEOUT");
    await sleep(target.pollMs);
  }
}
