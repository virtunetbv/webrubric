import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalize } from "../hash/jcs.js";
import { parseIJson } from "../hash/ijson.js";
import { INDEX_FILES, validateArtifactIndex, type IndexDefect, type IndexEntry } from "./artifact-index.js";
import { runSchemas } from "./run-schema.js";

/**
 * Unit integrity — plan §11.2, §19.
 *
 * Finalization promises exactly two observable states: "not finalized" and "finalized **and
 * valid**". This is the one surface that decides the second half. Everything a reader needs in
 * order to trust a unit directory is checked here, in one place, so no consumer has to assemble
 * its own partial version of the check and get it subtly wrong.
 *
 * Four questions, in order, because each depends on the last:
 *
 *   1. do `index.json`, `unit.json`, and `score-input.json` parse as **strict I-JSON** — fatal
 *      UTF-8, no BOM, no duplicate members, no trailing content;
 *   2. does each match its published schema;
 *   3. does the index describe **exactly** the artifacts present, with the right sizes and
 *      digests, in canonical order;
 *   4. is `index.sha256` the SHA-256 of the JCS canonicalization of the parsed index.
 *
 * **Honest scope, unchanged.** This detects *accidental* corruption: truncated writes, dropped or
 * added files, inadvertent edits, transfer damage. It is **not** tamper-evidence. An actor able to
 * edit an artifact can also recompute `index.json` and `index.sha256`, which live in the same
 * writable directory. Detecting that needs a signature over a key this tool does not hold, and no
 * signing is claimed or implied.
 */

export type UnitDefect =
  | IndexDefect
  | "INDEX_UNREADABLE"
  | "INDEX_NOT_IJSON"
  | "INDEX_SCHEMA_INVALID"
  | "DIGEST_FILE_UNREADABLE"
  | "DIGEST_FILE_MALFORMED"
  | "DIGEST_FILE_MISMATCH"
  | "ARTIFACT_UNREADABLE"
  | "ARTIFACT_NOT_IJSON"
  | "ARTIFACT_SCHEMA_INVALID";

/** The run artifacts whose own contract is part of unit validity. */
const VALIDATED_ARTIFACTS = [
  { file: "unit.json", schema: runSchemas.unit },
  { file: "score-input.json", schema: runSchemas.scoreInput },
] as const;

/**
 * Returns every defect found, deduplicated. An empty list is the whole claim: this directory is a
 * finalized, internally consistent unit.
 *
 * Defect codes only — no path, no parser detail, no artifact content ever leaves this function
 * (§14.1).
 */
export function verifyUnit(root: string): UnitDefect[] {
  const defects = new Set<UnitDefect>();

  let indexBytes: Buffer;
  try {
    indexBytes = readFileSync(join(root, INDEX_FILES.index));
  } catch {
    // Without the index there is nothing left to check against.
    return ["INDEX_UNREADABLE"];
  }

  // Raw bytes to the strict parser, never decoded text: decoding first would replace an invalid
  // UTF-8 sequence with U+FFFD and strip a BOM, laundering a corrupt index into a valid-looking
  // one — the same defect the probe boundary closes.
  let parsedIndex: unknown;
  try {
    parsedIndex = parseIJson(indexBytes);
  } catch {
    return ["INDEX_NOT_IJSON"];
  }

  const shaped = runSchemas.index.safeParse(parsedIndex);
  if (!shaped.success) return ["INDEX_SCHEMA_INVALID"];
  const entries: readonly IndexEntry[] = shaped.data;

  for (const defect of validateArtifactIndex(root, entries)) defects.add(defect);

  // The digest covers the *parsed* index, so an equivalent re-serialization with different
  // whitespace or member order still verifies — JCS is what makes that well defined.
  let digestLine: string;
  try {
    digestLine = readFileSync(join(root, INDEX_FILES.digest), "utf8");
  } catch {
    defects.add("DIGEST_FILE_UNREADABLE");
    return [...defects];
  }
  // The published definition, not a copy of it: a second regular expression here could drift from
  // `run.v1.schema.json` and let production accept bytes the contract rejects.
  if (!runSchemas.indexDigestFile.safeParse(digestLine).success) {
    defects.add("DIGEST_FILE_MALFORMED");
  } else {
    const expected = createHash("sha256").update(canonicalize(parsedIndex as never)).digest("hex");
    if (digestLine.trimEnd() !== expected) defects.add("DIGEST_FILE_MISMATCH");
  }

  for (const artifact of VALIDATED_ARTIFACTS) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(root, artifact.file));
    } catch {
      defects.add("ARTIFACT_UNREADABLE");
      continue;
    }
    let parsed: unknown;
    try {
      parsed = parseIJson(bytes);
    } catch {
      defects.add("ARTIFACT_NOT_IJSON");
      continue;
    }
    if (!artifact.schema.safeParse(parsed).success) defects.add("ARTIFACT_SCHEMA_INVALID");
  }

  return [...defects];
}
