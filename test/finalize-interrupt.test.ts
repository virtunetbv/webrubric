import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { INDEX_FILES, validateArtifactIndex } from "../src/evidence/artifact-index.js";
import { runSchemas } from "../src/evidence/run-schema.js";
import { finalizeUnit } from "../src/evidence/unit-writer.js";
import { canonicalize } from "../src/hash/jcs.js";
import { REPO_ROOT } from "./support/entrypoint.js";

/**
 * Blocker 1 — what a *hard kill* leaves behind.
 *
 * Every other finalization test observes a failure the process itself handled. This one observes
 * the case no handler can reach: `SIGKILL` at the commit boundary. The child parks at a chosen
 * point and announces it, the parent kills it there, and the filesystem is inspected afterwards.
 * Nothing is timed — the marker file is a gate, so the kill lands where it is meant to.
 *
 * The invariant under test is the one the previous protocol broke: the destination is **absent or
 * complete**, never an empty shell that poisons the path for every later writer.
 */

const CHILD = join(REPO_ROOT, "test", "support", "finalize-child.mjs");

const scratch = (): string => mkdtempSync(join(tmpdir(), "webrubric-interrupt-"));

/**
 * Integrity of the index and its digest over whatever survived.
 *
 * The child writes placeholder artifacts rather than a real collected unit, so the run-artifact
 * *schemas* are not the subject here — `test/verify-unit.test.ts` owns those against a genuine
 * unit. What this file asks is narrower and is exactly what "complete" means for a commit: does
 * the index describe precisely the files present, and does `index.sha256` match it.
 */
function indexDefects(root: string): string[] {
  const parsed = JSON.parse(readFileSync(join(root, INDEX_FILES.index), "utf8")) as unknown;
  const shaped = runSchemas.index.safeParse(parsed);
  if (!shaped.success) return ["INDEX_SCHEMA_INVALID"];

  const defects: string[] = [...validateArtifactIndex(root, shaped.data)];
  const digestFile = readFileSync(join(root, INDEX_FILES.digest), "utf8");
  if (!runSchemas.indexDigestFile.safeParse(digestFile).success) {
    defects.push("DIGEST_FILE_MALFORMED");
  } else if (
    digestFile.trimEnd() !== createHash("sha256").update(canonicalize(parsed as never)).digest("hex")
  ) {
    defects.push("DIGEST_FILE_MISMATCH");
  }
  return defects;
}

/** Waits for the child's announcement. A gate on an event, not a sleep on a guess. */
async function waitForFile(path: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error("child never reached its parking point");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Runs the child to its parking point, kills it there, and returns once it is gone. */
async function killAtParkingPoint(mode: string, destination: string): Promise<void> {
  const marker = join(mkdtempSync(join(tmpdir(), "webrubric-marker-")), "ready");
  const child = spawn(process.execPath, [CHILD, mode, destination, marker], { stdio: "ignore" });
  const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
  try {
    await waitForFile(marker);
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
}

describe("a hard kill at the commit boundary", () => {
  it("leaves the destination absent when killed before the commit", async () => {
    const parent = scratch();
    const destination = join(parent, "unit-1");

    await killAtParkingPoint("before-commit", destination);

    // Absent — not an empty directory, which is what the reservation protocol left here.
    expect(existsSync(destination)).toBe(false);
    // The only residue is the hidden temporary, which never occupies the destination name.
    for (const entry of readdirSync(parent)) {
      expect(entry.startsWith(".webrubric-unit-")).toBe(true);
    }
  });

  /**
   * The consequence that made the old behaviour blocking: an abandoned empty destination failed
   * every later writer with `EEXIST` until an operator removed it by hand.
   */
  it("leaves the destination usable by the next writer after that kill", async () => {
    const parent = scratch();
    const destination = join(parent, "unit-1");

    await killAtParkingPoint("before-commit", destination);

    await finalizeUnit(destination, { "unit.json": '{"a":1}\n', "score-input.json": '{"b":2}\n' });

    expect(readdirSync(destination).sort()).toEqual([
      "index.json",
      "index.sha256",
      "score-input.json",
      "unit.json",
    ]);
    expect(indexDefects(destination)).toEqual([]);
  });

  it("leaves a complete, valid, indexed unit when killed after the commit", async () => {
    const parent = scratch();
    const destination = join(parent, "unit-1");

    await killAtParkingPoint("after-commit", destination);

    expect(existsSync(destination)).toBe(true);
    expect(readdirSync(destination).sort()).toEqual([
      "index.json",
      "index.sha256",
      "score-input.json",
      "unit.json",
    ]);
    // Complete means verifiable: the index and its digest describe exactly what survived.
    expect(indexDefects(destination)).toEqual([]);
    expect(readFileSync(join(destination, "unit.json"), "utf8")).toBe('{"a":1}\n');
    // The temporary source is gone: the rename moved it, it was not copied.
    expect(readdirSync(parent)).toEqual(["unit-1"]);
  });
});
