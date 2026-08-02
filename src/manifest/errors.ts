/**
 * Fixed validation vocabulary — plan §14.1.
 *
 * Every rejection is a code from this list plus, at most, operator-authored identifiers taken
 * from the manifest (a journey id, a viewport name). No parser message, no Zod issue, no Node
 * error, no field value, no host and no path is ever forwarded. `validate` and `run` render
 * findings through the one formatter below, so both commands emit identical text.
 *
 * Every code here is reachable. Domains the schema rejects outright are not duplicated as
 * invariants, because `load.ts` throws before invariants run.
 */

export type ValidationCode =
  // Input and parse boundary
  | "MANIFEST_UNREADABLE"
  | "MANIFEST_NOT_IJSON"
  | "MANIFEST_SCHEMA_INVALID"
  | "MANIFEST_PATH_INVALID"
  | "BASE_URL_INVALID"
  /** A bounded path resolved off the base origin — the post-resolution half of §7.1a. */
  | "PATH_NOT_SAME_ORIGIN"
  // Structural invariants (§7.2)
  | "NO_SCORED_JOURNEY"
  | "APPLICABILITY_REASON_MISSING"
  | "APPLICABILITY_FLOOR"
  | "APPLICABILITY_DUPLICATE_DIMENSION"
  | "SECRET_TOO_SHORT"
  | "SECRET_ABSENT"
  | "SECRET_DECLARATION_DUPLICATE"
  | "AUTH_SECRET_UNDECLARED"
  | "AUTH_SECRET_UNUSED"
  // Domain invariants (§7.2)
  | "VIEWPORT_NAME_DUPLICATE"
  | "JOURNEY_VIEWPORT_UNDECLARED"
  | "JOURNEY_ID_DUPLICATE"
  | "ASSERTIONS_REQUIRED_FOR_D1"
  | "BUDGET_REQUIRED_FOR_D4"
  | "BUDGET_VIEWPORT_UNDECLARED"
  | "BUDGET_DUPLICATE"
  | "POINTERS_NOT_CANONICAL"
  // Checkpoint identity (§7.2, §13)
  | "CHECKPOINTS_REQUIRED"
  | "CHECKPOINT_ID_DUPLICATE"
  | "CHECKPOINT_NOT_PRODUCED"
  | "CHECKPOINT_PRODUCED_TWICE"
  | "SNAPSHOT_CHECKPOINT_UNDECLARED"
  | "FINAL_SNAPSHOT_REQUIRED"
  | "DATA_INTEGRITY_SOURCE_INVALID"
  | "RESPONSE_IDLE_WINDOW_INVALID"
  // Schedule (§7.1)
  | "SCHEDULE_MULTIPLE_MUTATORS"
  // CLI
  | "UNIT_ORDINAL_OUT_OF_RANGE"
  | "LABEL_INVALID"
  | "OUT_INVALID"
  | "RUN_NOT_IMPLEMENTED";

export interface Finding {
  readonly code: ValidationCode;
  /** Operator-authored journey id, when the finding is local to one journey. */
  readonly journeyId?: string;
  /** Operator-authored viewport name, when the finding is local to one viewport. */
  readonly viewportName?: string;
  /** Dimension identifier D1–D5 — a fixed enum, not user text. */
  readonly dimension?: string;
}

export class ValidationFailure extends Error {
  readonly findings: readonly Finding[];
  constructor(findings: readonly Finding[]) {
    super("VALIDATION_FAILED");
    this.name = "ValidationFailure";
    this.findings = findings;
  }
}

/** The single rendering path, so `validate` and `run` cannot diverge in wording. */
export function formatFindings(findings: readonly Finding[]): string {
  return findings
    .map((finding) => {
      let line = `ERROR ${finding.code}`;
      if (finding.dimension !== undefined) line += ` dimension=${finding.dimension}`;
      if (finding.journeyId !== undefined) line += ` journey=${finding.journeyId}`;
      if (finding.viewportName !== undefined) line += ` viewport=${finding.viewportName}`;
      return line;
    })
    .join("\n");
}
