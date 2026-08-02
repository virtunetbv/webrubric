/**
 * The run-time error boundary — plan §14.1.
 *
 * Every exception crossing the browser, network, or probe boundary is caught in `src/run/` and
 * converted into a fixed code plus operator-authored identifiers only. The default formatter
 * never forwards a raw `.message`, `.stack`, `.cause`, a URL, host, path, source file, response
 * body, or any browser-supplied text.
 *
 * `RunErrorContext` deliberately admits **no free-text field**. Forwarding app text is therefore
 * a type error rather than a review oversight, which is what `test/run-boundary.test.ts` asserts.
 */

export type RunErrorCode =
  | "NAVIGATION_FAILED"
  | "PROBE_UNREACHABLE"
  | "PROBE_UNPARSEABLE"
  | "PROBE_POINTER_UNRESOLVED"
  | "PROBE_VALUE_DOMAIN"
  | "PREPARED_STATE_MISMATCH"
  | "CROSS_ORIGIN_REDIRECT"
  | "PAGE_ERROR"
  | "READINESS_TIMEOUT"
  | "BROWSER_LAUNCH_FAILED"
  | "BROWSER_CRASHED"
  | "STEP_FAILED"
  | "AUTH_FAILED"
  | "HOLDOUT_TREE_MISSING"
  | "UNIT_WRITE_FAILED"
  | "CANCELLED";

/**
 * Identifiers that may accompany a code. Every one is either operator-authored in the manifest
 * or a bounded integer — never application-supplied text.
 */
export interface RunErrorContext {
  readonly journeyId?: string;
  readonly viewportName?: string;
  readonly checkpointId?: string;
  readonly stepOrdinal?: number;
}

export class RunError extends Error {
  readonly code: RunErrorCode;
  readonly context: RunErrorContext;

  constructor(code: RunErrorCode, context: RunErrorContext = {}) {
    // The message is the code and nothing else. No cause is attached: an attached cause would
    // travel with the error and could be printed by any downstream formatter.
    super(code);
    this.name = "RunError";
    this.code = code;
    this.context = context;
  }
}

/**
 * Translates any thrown value into a fixed code. The raw value stays in this frame and is
 * discarded — it is never read, stringified, inspected, or truncated.
 */
export function translate(code: RunErrorCode, context: RunErrorContext = {}): RunError {
  return new RunError(code, context);
}

/** The one rendering path for run findings: fixed code plus manifest-owned identifiers. */
export function formatRunError(error: RunError): string {
  let line = `ERROR ${error.code}`;
  if (error.context.journeyId !== undefined) line += ` journey=${error.context.journeyId}`;
  if (error.context.viewportName !== undefined) line += ` viewport=${error.context.viewportName}`;
  if (error.context.checkpointId !== undefined) line += ` checkpoint=${error.context.checkpointId}`;
  if (error.context.stepOrdinal !== undefined) line += ` step=${error.context.stepOrdinal}`;
  return line;
}
