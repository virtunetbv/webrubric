import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { FileTreeError, walkTree } from "../hash/file-tree.js";

/**
 * The artifact index — plan §11.2.
 *
 * `index.json` uses **the same path encoding and ordering as `fileTreeHash`**: POSIX relative
 * paths from the unit directory, NFC-normalized, byte-wise ascending. Its path set must equal
 * exactly the finalized regular artifacts minus the two index files themselves.
 *
 * Honest scope, restated wherever this is used: the index detects **accidental** corruption —
 * truncated writes, partial artifacts, dropped files, inadvertent edits. It does not detect an
 * actor who can edit both an artifact and `index.json`, because both live in the same writable
 * directory.
 */

export const INDEX_FILES = { index: "index.json", digest: "index.sha256" } as const;

export interface IndexEntry {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export type IndexDefect =
  | "NON_REGULAR_ARTIFACT"
  | "ARTIFACT_NAME_INVALID_UTF8"
  | "ARTIFACT_NAME_COLLISION"
  | "ARTIFACT_PATH_INVALID"
  | "INDEX_ENTRY_MISSING"
  | "INDEX_ENTRY_EXTRA"
  | "INDEX_ENTRY_DUPLICATE"
  | "INDEX_ORDER_INVALID"
  | "INDEX_PATH_NOT_NFC"
  | "INDEX_DIGEST_MISMATCH"
  | "INDEX_BYTES_MISMATCH";

export class ArtifactIndexError extends Error {
  readonly code: IndexDefect;
  constructor(code: IndexDefect) {
    super(code);
    this.name = "ArtifactIndexError";
    this.code = code;
  }
}

const byteOrder = (a: string, b: string): number =>
  Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

/**
 * A tree defect stated in the index's own vocabulary. The walk's guarantees are the point: a
 * filename that is not valid UTF-8 would otherwise be replacement-charactered into a *different*
 * path, and two names that normalize to one NFC string would silently collapse into a single
 * index entry — either way the index would describe a tree that is not the one on disk.
 */
const asIndexDefect = (error: FileTreeError): IndexDefect => {
  switch (error.code) {
    case "INVALID_UTF8_NAME":
      return "ARTIFACT_NAME_INVALID_UTF8";
    case "NORMALIZATION_COLLISION":
      return "ARTIFACT_NAME_COLLISION";
    case "INVALID_PATH_COMPONENT":
      return "ARTIFACT_PATH_INVALID";
    default:
      return "NON_REGULAR_ARTIFACT";
  }
};

/**
 * Enumerates finalized regular artifacts, in the index's canonical order.
 *
 * The two index files are excluded at the top level only — they describe the unit and cannot
 * describe themselves — and they are still `lstat`ed before being skipped, so neither can be a
 * symlink out of the unit.
 */
export function buildArtifactIndex(root: string): IndexEntry[] {
  let entries;
  try {
    entries = walkTree(root, { exclude: [INDEX_FILES.index, INDEX_FILES.digest] });
  } catch (error) {
    if (error instanceof FileTreeError) throw new ArtifactIndexError(asIndexDefect(error));
    throw error;
  }
  return entries.map((entry) => {
    const bytes = readFileSync(entry.absolutePath);
    return {
      path: entry.relativePath,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  });
}

/**
 * Re-derives the index from the directory and reports every defect class the plan enumerates.
 * Returns an empty list when the supplied index is exactly right.
 */
export function validateArtifactIndex(root: string, supplied: readonly IndexEntry[]): IndexDefect[] {
  const defects = new Set<IndexDefect>();

  let actual: IndexEntry[];
  try {
    actual = buildArtifactIndex(root);
  } catch (error) {
    if (error instanceof ArtifactIndexError) return [error.code];
    throw error;
  }

  const seen = new Set<string>();
  for (const entry of supplied) {
    if (seen.has(entry.path)) defects.add("INDEX_ENTRY_DUPLICATE");
    seen.add(entry.path);
    if (entry.path.normalize("NFC") !== entry.path) defects.add("INDEX_PATH_NOT_NFC");
  }

  for (let i = 1; i < supplied.length; i += 1) {
    if (byteOrder(supplied[i - 1]!.path, supplied[i]!.path) >= 0) defects.add("INDEX_ORDER_INVALID");
  }

  const actualByPath = new Map(actual.map((entry) => [entry.path, entry]));
  for (const entry of supplied) {
    const match = actualByPath.get(entry.path);
    if (match === undefined) {
      defects.add("INDEX_ENTRY_EXTRA");
      continue;
    }
    if (match.sha256 !== entry.sha256) defects.add("INDEX_DIGEST_MISMATCH");
    if (match.bytes !== entry.bytes) defects.add("INDEX_BYTES_MISMATCH");
  }
  for (const entry of actual) {
    if (!seen.has(entry.path)) defects.add("INDEX_ENTRY_MISSING");
  }

  return [...defects];
}
