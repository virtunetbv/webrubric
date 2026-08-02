import { readFileSync } from "node:fs";
import { IJsonError, parseIJson, type IJsonValue } from "../hash/ijson.js";
import { jcsSha256Hex } from "../hash/jcs.js";
import { ValidationFailure, type Finding } from "./errors.js";
import { checkInvariants } from "./invariants.js";
import { BOUNDED_PATH_MARKER, manifestSchema, type Manifest } from "./schema.js";
import {
  checkScheduleInvariants,
  expandSchedule,
  holdoutModeFor,
  type SelectedSchedule,
} from "./schedule.js";

/**
 * The one manifest pipeline — plan §7, §7.1, §7.2, §11.1. `validate` and `run`'s preflight both
 * enter here, so there is exactly one parser, one schema validator, one invariant set, one
 * base-url validator, and one schedule selector (s5-1).
 *
 * Order matters: strict I-JSON parse (not `JSON.parse`), then schema validation and
 * default-filling, then invariants, then schedule expansion. The hash is taken over the
 * normalized manifest, so it is defined only for input that already passed the contract.
 */

export interface LoadOptions {
  readonly includeHoldout: boolean;
  /** Injected so secret-presence rules are testable without mutating the real environment. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface LoadedManifest {
  readonly manifest: Manifest;
  /** `SHA-256(JCS(normalizedManifest))` — lowercase hex, no runtime locator inside (§11.1). */
  readonly manifestHash: string;
  readonly schedule: SelectedSchedule;
}

/** Parses bytes through the strict I-JSON path. Never `JSON.parse` (§11.1). */
export function parseManifestBytes(bytes: Uint8Array): IJsonValue {
  try {
    return parseIJson(bytes);
  } catch (error) {
    if (error instanceof IJsonError) throw new ValidationFailure([{ code: "MANIFEST_NOT_IJSON" }]);
    throw error;
  }
}

export function loadManifestFromBytes(bytes: Uint8Array, options: LoadOptions): LoadedManifest {
  const parsed = parseManifestBytes(bytes);

  const result = manifestSchema.safeParse(parsed);
  if (!result.success) {
    // Zod's issue list is never forwarded — it quotes offending values (§14.1). Only the
    // marker this repository authored on the bounded-path refinement is read, so that the URL
    // boundary reports its own fixed code rather than a generic schema failure.
    const issues = result.error.issues;
    const pathIssues = issues.filter((issue) => issue.message === BOUNDED_PATH_MARKER);
    const findings: Finding[] = pathIssues.map(() => ({ code: "MANIFEST_PATH_INVALID" as const }));
    if (pathIssues.length !== issues.length) findings.push({ code: "MANIFEST_SCHEMA_INVALID" });
    throw new ValidationFailure(findings);
  }
  const manifest = result.data;

  const findings: Finding[] = [...checkInvariants(manifest, { env: options.env ?? process.env })];

  const schedule = expandSchedule(manifest, holdoutModeFor(options.includeHoldout));
  findings.push(...checkScheduleInvariants(schedule));

  if (findings.length > 0) throw new ValidationFailure(findings);

  return {
    manifest,
    // The normalized manifest is the default-filled, schema-validated object — and it contains
    // no runtime locator, so baseline and candidate at different `--base-url` values hash
    // identically (s2-2).
    manifestHash: jcsSha256Hex(manifest as unknown as IJsonValue),
    schedule,
  };
}

export function loadManifest(path: string, options: LoadOptions): LoadedManifest {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    // The path the operator typed is not echoed back.
    throw new ValidationFailure([{ code: "MANIFEST_UNREADABLE" }]);
  }
  return loadManifestFromBytes(bytes, options);
}
