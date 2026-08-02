import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalize } from "../hash/jcs.js";
import { buildArtifactIndex, INDEX_FILES } from "./artifact-index.js";

/**
 * Atomic finalization — plan §11.2, §14.1, §19.
 *
 * Finalization is **one rename into place**. Everything is written into a temporary directory in
 * the *same parent* as the destination — same filesystem, so the rename is atomic — and the unit
 * becomes visible in a single operation. The observable states are therefore "not finalized" and
 * "finalized and valid", with nothing between: no signal, crash, or error can produce a
 * half-finalized unit.
 *
 * No existing **run unit** is ever merged into or overwritten. Re-running into a finalized
 * directory is refused.
 *
 * **The commit is exactly one syscall.** `renameSync(temporary, destination)` and nothing else.
 * There is no preceding `existsSync`, and no directory is created at the destination beforehand:
 * both are check-then-act, and the second also leaves an empty destination behind if the process
 * dies between reserving and renaming. With a single syscall the destination is observably absent
 * until the kernel makes it complete, and there is no window in between — which is what "absent or
 * complete" requires.
 *
 * **What the commit does with each destination.** This is the accepted contract, not an
 * approximation of a stricter one:
 *
 * | Destination at commit time | `rename(2)` result | Outcome |
 * |---|---|---|
 * | absent | succeeds | the unit appears, complete |
 * | **empty directory** | **succeeds, replacing it** | **approved** — holds no evidence |
 * | non-empty directory — including any finalized unit | `ENOTEMPTY` (or `EEXIST`) | refused, untouched |
 * | regular file | `ENOTDIR` | refused, untouched |
 * | symbolic link | `ENOTDIR` | refused, untouched, not followed |
 *
 * An empty directory is not a run unit and contains no evidence bytes, so replacing it destroys
 * nothing; it is also what lets a run recover on its own from a destination an earlier crash left
 * behind. A finalized unit always contains four artifacts, so a *concurrent writer* racing the
 * same destination is refused by `ENOTEMPTY` — that is a property of `rename(2)` itself, not a
 * lock, so it holds between unrelated processes.
 */

export class UnitWriteError extends Error {
  readonly code: "UNIT_DESTINATION_EXISTS" | "UNIT_WRITE_FAILED";
  constructor(code: "UNIT_DESTINATION_EXISTS" | "UNIT_WRITE_FAILED") {
    super(code);
    this.name = "UnitWriteError";
    this.code = code;
  }
}

export interface FinalizeOptions {
  /**
   * Runs after every artifact is written but before the rename. Used by tests to observe the
   * temporary location and to induce a pre-commit failure; used by `run` to take the last
   * cancellation check before the commit becomes irreversible.
   */
  readonly beforeCommit?: (temporaryDir: string) => void | Promise<void>;
}

/** Artifact relative path → exact file contents. Directories are created as needed. */
export type UnitArtifacts = Readonly<Record<string, string>>;

export async function finalizeUnit(
  destination: string,
  artifacts: UnitArtifacts,
  options: FinalizeOptions = {},
): Promise<void> {
  const parent = dirname(destination);
  mkdirSync(parent, { recursive: true });
  const temporary = mkdtempSync(join(parent, ".webrubric-unit-"));

  try {
    for (const [relative, contents] of Object.entries(artifacts)) {
      const target = join(temporary, relative);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, contents);
    }

    // The index covers exactly the artifacts above; the digest covers the parsed index.
    const index = buildArtifactIndex(temporary);
    const serialized = `${JSON.stringify(index, null, 2)}\n`;
    writeFileSync(join(temporary, INDEX_FILES.index), serialized);
    const digest = createHash("sha256").update(canonicalize(JSON.parse(serialized))).digest("hex");
    writeFileSync(join(temporary, INDEX_FILES.digest), `${digest}\n`);

    await options.beforeCommit?.(temporary);

    // The commit. One syscall, and the first moment the destination path is touched at all.
    try {
      renameSync(temporary, destination);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // The destination was occupied. POSIX permits either code for a non-empty directory target,
      // and reports a non-directory target as ENOTDIR. In every case nothing there was modified.
      if (code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOTDIR") {
        throw new UnitWriteError("UNIT_DESTINATION_EXISTS");
      }
      throw new UnitWriteError("UNIT_WRITE_FAILED");
    }
  } catch (error) {
    // Ordinary failure, cancellation, and a refused commit all land here. Only the temporary
    // directory is removed — reached solely when the rename did not happen, so this can never
    // delete committed bytes, and it never touches the destination.
    rmSync(temporary, { recursive: true, force: true });
    throw error;
  }
}

/** Removes a temporary unit directory if it still exists. Safe to call more than once. */
export function discardTemporary(temporaryDir: string | null): void {
  if (temporaryDir === null) return;
  rmSync(temporaryDir, { recursive: true, force: true });
}
