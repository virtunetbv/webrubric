import { resolveSameOrigin } from "../manifest/url.js";
import { RunError, type RunErrorCode } from "./errors.js";

/**
 * The tool-issued fetch boundary — plan §12.4.
 *
 * Readiness and the prepared-state probe are requests WebRubric itself initiates. They use
 * `redirect: "manual"`, follow hops explicitly, and assert §7.1a origin equality on **every hop
 * and the final URL before any body is read**. A cross-origin hop aborts before the body exists
 * in this process at all.
 *
 * Page navigations are a different boundary: Playwright follows redirects internally, so that
 * chain is inspected post-hoc in `driver.ts`.
 */

/** Bounded so a redirect loop cannot spin; each hop is origin-checked regardless. */
const MAX_HOPS = 8;

export interface DirectedResponse {
  readonly status: number;
  /**
   * The body's **exact bytes**. Only reachable once every hop has passed the origin assertion.
   *
   * Bytes, never text: decoding here would replace an invalid UTF-8 sequence with U+FFFD and
   * silently strip a BOM, so a response the strict I-JSON parser must reject would be accepted.
   * The parser owns decoding, fatally.
   */
  bytes(): Promise<Uint8Array>;
}

export interface DirectedFetchOptions {
  readonly timeoutMs: number;
  /** Code to raise when the request cannot be completed at all. */
  readonly unreachableCode: RunErrorCode;
}

/**
 * Issues a GET for a bounded manifest path against the runtime base URL, following same-origin
 * redirects explicitly. Never throws a network error object: failures become fixed codes.
 */
export async function directedGet(
  baseUrl: URL,
  path: string,
  options: DirectedFetchOptions,
): Promise<DirectedResponse> {
  let current = resolveSameOrigin(baseUrl, path);
  if (current === null) throw new RunError("CROSS_ORIGIN_REDIRECT");

  const deadline = Date.now() + options.timeoutMs;
  for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new RunError(options.unreachableCode);

    let response: Response;
    try {
      response = await fetch(current, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(remaining),
        headers: { accept: "application/json, text/plain, */*" },
      });
    } catch {
      // The raw network error is discarded here; only the fixed code leaves this frame.
      throw new RunError(options.unreachableCode);
    }

    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location !== null) {
      // Resolve the hop and assert the origin *before* considering the body. A relative hop is
      // resolved against the current URL; anything landing off the base origin aborts.
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new RunError("CROSS_ORIGIN_REDIRECT");
      }
      if (next.origin !== baseUrl.origin) throw new RunError("CROSS_ORIGIN_REDIRECT");
      current = next;
      continue;
    }

    // Final URL re-asserted, then the body becomes readable.
    if (new URL(response.url === "" ? current.href : response.url).origin !== baseUrl.origin) {
      throw new RunError("CROSS_ORIGIN_REDIRECT");
    }
    const status = response.status;
    return {
      status,
      bytes: async () => {
        try {
          return new Uint8Array(await response.arrayBuffer());
        } catch {
          throw new RunError(options.unreachableCode);
        }
      },
    };
  }
  throw new RunError("CROSS_ORIGIN_REDIRECT");
}
