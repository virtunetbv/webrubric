import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * `fileTreeHash` — plan §11.1 steps 1–7. One algorithm, used for both `fixtureHash` and
 * `holdoutHash`.
 *
 * Entries are enumerated as raw bytes so a filename that is not valid UTF-8 aborts instead of
 * being replacement-charactered into a different path, and length-delimited records are what
 * stop two different trees producing one concatenation.
 *
 * Containment is part of the contract, not an afterthought: the root itself is `lstat`ed and
 * must be a real directory, an excluded top-level entry is `lstat`ed *before* it is skipped, and
 * every entry — directory as well as file — is normalized and registered before the recurse /
 * hash / exclude decision. Following a symlinked root would hash bytes outside the benchmark
 * root; normalizing only files would let `é/a` plus decomposed-`é/b` collide with `é/a` plus
 * `é/b`.
 */

export type FileTreeErrorCode =
  | "NON_DIRECTORY_ROOT"
  | "NON_REGULAR_ENTRY"
  | "INVALID_UTF8_NAME"
  | "NORMALIZATION_COLLISION"
  | "INVALID_PATH_COMPONENT";

export class FileTreeError extends Error {
  readonly code: FileTreeErrorCode;
  constructor(code: FileTreeErrorCode) {
    // Fixed code only — a filesystem path is not forwarded (§14.1).
    super(code);
    this.name = "FileTreeError";
    this.code = code;
  }
}

export interface FileTreeOptions {
  /** Top-level entry names to omit, e.g. `holdout` when computing `fixtureHash`. */
  readonly exclude?: readonly string[];
}

/** One regular file reached by the walk: its NFC relative path and the path to read it from. */
export interface TreeEntry {
  readonly relativePath: string;
  readonly absolutePath: string;
}

const decodeName = (raw: Buffer): string => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    throw new FileTreeError("INVALID_UTF8_NAME");
  }
};

/**
 * The one tree walk in WebRubric, shared by `fileTreeHash` and the artifact index.
 *
 * Shared deliberately: the containment guarantees below — raw-byte names, a fatal UTF-8 decode,
 * NFC-collision detection, `lstat` rather than `stat`, and rejected `.`/`..`/NUL components —
 * are exactly the guarantees an artifact index needs. A second walker would be a second place for
 * them to drift out of step.
 *
 * Entries come back byte-wise ascending by NFC relative path, which is the order both callers
 * require.
 */
export function walkTree(root: string, options: FileTreeOptions = {}): TreeEntry[] {
  // The supplied root must be a real directory. A symlinked root would silently move the walk
  // outside the benchmark root.
  if (!lstatSync(root).isDirectory()) throw new FileTreeError("NON_DIRECTORY_ROOT");

  const entries: TreeEntry[] = [];
  /** Normalized relative path to the single on-disk path allowed to occupy it. */
  const seen = new Map<string, string>();

  const register = (normalized: string, absolute: string): void => {
    if (normalized.includes("\u0000")) throw new FileTreeError("INVALID_PATH_COMPONENT");
    for (const component of normalized.split("/")) {
      if (component === "." || component === "..") throw new FileTreeError("INVALID_PATH_COMPONENT");
    }
    // Two distinct on-disk names can normalize to one NFC string; which one survived would
    // otherwise depend on traversal order, so the hash would not be a function of the tree.
    // Directories are registered too: colliding directory names are a collision even when
    // their children differ.
    const previous = seen.get(normalized);
    if (previous !== undefined && previous !== absolute) throw new FileTreeError("NORMALIZATION_COLLISION");
    seen.set(normalized, absolute);
  };

  const visit = (directory: string, prefix: string): void => {
    // Raw bytes: Node returns Buffer names, which is the only way to detect a non-UTF-8 name.
    for (const raw of readdirSync(directory, { encoding: "buffer" })) {
      const name = decodeName(raw);
      const relative = prefix === "" ? name : `${prefix}/${name}`;
      const absolute = join(directory, name);
      const normalized = relative.normalize("NFC");
      // lstat, never stat: a symlink must be detected, not followed — and this happens before
      // the exclusion decision, so an excluded `holdout` symlink cannot slip through.
      const stats = lstatSync(absolute);
      if (!stats.isDirectory() && !stats.isFile()) throw new FileTreeError("NON_REGULAR_ENTRY");
      register(normalized, absolute);
      if (prefix === "" && options.exclude?.includes(name) === true) continue;
      if (stats.isDirectory()) {
        visit(absolute, relative);
        continue;
      }
      entries.push({ relativePath: normalized, absolutePath: absolute });
    }
  };

  visit(root, "");
  entries.sort((a, b) =>
    Buffer.compare(Buffer.from(a.relativePath, "utf8"), Buffer.from(b.relativePath, "utf8")),
  );
  return entries;
}

const uint64be = (value: number | bigint): Buffer => {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(value));
  return buffer;
};

export function fileTreeHash(root: string, options: FileTreeOptions = {}): string {
  // Byte-wise ascending order of the NFC UTF-8 relative path is guaranteed by the walk.
  const entries = walkTree(root, options);

  const digest = createHash("sha256");
  digest.update(uint64be(entries.length));
  for (const entry of entries) {
    const pathBytes = Buffer.from(entry.relativePath, "utf8");
    const contents = readFileSync(entry.absolutePath);
    digest.update(uint64be(pathBytes.length));
    digest.update(pathBytes);
    digest.update(uint64be(contents.length));
    digest.update(createHash("sha256").update(contents).digest());
  }
  return digest.digest("hex");
}
