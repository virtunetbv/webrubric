import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { finalizeUnit } from "../src/evidence/unit-writer.js";
import { RunError } from "../src/run/errors.js";
import { lifecyclePhase, waitForGate } from "../src/run/lifecycle.js";
import { finalizeUnitAtBoundary, resolveTreeHashes } from "../src/run/execute.js";

/**
 * The collection boundary — corrections found by the parent's hardened browser run.
 *
 * Each case here is the locally exercisable half of a failure the browser suite surfaced, so the
 * fix is pinned by a test that needs no browser.
 */

const scratch = () => mkdtempSync(join(tmpdir(), "webrubric-boundary-"));

function codeFor(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof RunError) return error.code;
    throw error;
  }
  throw new Error("expected a RunError");
}

/**
 * §11.1: `holdoutHash` is `fileTreeHash(benchmarkRoot/holdout)` when included and the explicit
 * `null` sentinel when excluded. An **empty but present** `holdout/` yields a real hash, distinct
 * from `null`. "Included but absent" is not a case the contract admits, so it must fail closed —
 * never exit 6, and never a fabricated hash.
 */
describe("tree hashes for the selected mode", () => {
  it("returns the null sentinel when holdouts are excluded, without touching holdout/", () => {
    const root = scratch();
    writeFileSync(join(root, "manifest.json"), "{}\n");
    const hashes = resolveTreeHashes(root, "excluded");
    expect(hashes.holdoutHash).toBeNull();
    expect(hashes.fixtureHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("hashes an empty but present holdout tree to a real digest distinct from null", () => {
    const root = scratch();
    writeFileSync(join(root, "manifest.json"), "{}\n");
    mkdirSync(join(root, "holdout"));
    const hashes = resolveTreeHashes(root, "included");
    expect(hashes.holdoutHash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashes.holdoutHash).not.toBeNull();
  });

  it("gives a populated holdout tree a different hash from an empty one", () => {
    const empty = scratch();
    writeFileSync(join(empty, "manifest.json"), "{}\n");
    mkdirSync(join(empty, "holdout"));

    const populated = scratch();
    writeFileSync(join(populated, "manifest.json"), "{}\n");
    mkdirSync(join(populated, "holdout"));
    writeFileSync(join(populated, "holdout", "extra.json"), "{}\n");

    expect(resolveTreeHashes(populated, "included").holdoutHash).not.toBe(
      resolveTreeHashes(empty, "included").holdoutHash,
    );
  });

  it("excludes the holdout subtree from fixtureHash", () => {
    const withHoldout = scratch();
    writeFileSync(join(withHoldout, "manifest.json"), "{}\n");
    mkdirSync(join(withHoldout, "holdout"));
    writeFileSync(join(withHoldout, "holdout", "secret.json"), "{}\n");

    const bare = scratch();
    writeFileSync(join(bare, "manifest.json"), "{}\n");

    expect(resolveTreeHashes(withHoldout, "included").fixtureHash).toBe(
      resolveTreeHashes(bare, "excluded").fixtureHash,
    );
  });

  it("fails closed with a fixed code when holdouts are included but the tree is absent", () => {
    const root = scratch();
    writeFileSync(join(root, "manifest.json"), "{}\n");
    expect(codeFor(() => resolveTreeHashes(root, "included"))).toBe("HOLDOUT_TREE_MISSING");
  });

  it("fails closed when holdout/ exists but is not a directory", () => {
    const root = scratch();
    writeFileSync(join(root, "manifest.json"), "{}\n");
    writeFileSync(join(root, "holdout"), "not a directory\n");
    expect(codeFor(() => resolveTreeHashes(root, "included"))).toBe("HOLDOUT_TREE_MISSING");
  });
});

/**
 * A pre-existing destination is a collection-boundary failure, not an internal error: it must be
 * exit 4 with a fixed code, and the finalized bytes already there must not change.
 */
describe("finalization at the collection boundary", () => {
  const artifacts = { "unit.json": '{"a":1}\n', "score-input.json": '{"b":2}\n' };

  it("translates a write failure into the fixed run vocabulary", async () => {
    const parent = scratch();
    const destination = join(parent, "unit-1");
    await finalizeUnit(destination, artifacts);

    let code: string | undefined;
    try {
      await finalizeUnitAtBoundary(destination, artifacts);
    } catch (error) {
      code = (error as RunError).code;
    }
    expect(code).toBe("UNIT_WRITE_FAILED");
  });

  it("leaves the pre-existing unit byte-identical and adds no temporary sibling", async () => {
    const parent = scratch();
    const destination = join(parent, "unit-1");
    await finalizeUnit(destination, artifacts);
    const before = readdirSync(destination)
      .sort()
      .map((name) => [name, readFileSync(join(destination, name), "utf8")]);

    await expect(finalizeUnitAtBoundary(destination, { "unit.json": '{"a":999}\n' })).rejects.toThrow(
      RunError,
    );

    const after = readdirSync(destination)
      .sort()
      .map((name) => [name, readFileSync(join(destination, name), "utf8")]);
    expect(after).toEqual(before);
    expect(readdirSync(parent)).toEqual(["unit-1"]);
  });

  it("forwards no path, message, or cause in the translated error", async () => {
    const parent = scratch();
    const destination = join(parent, "unit-1");
    await finalizeUnit(destination, artifacts);

    let error: RunError | undefined;
    try {
      await finalizeUnitAtBoundary(destination, artifacts);
    } catch (thrown) {
      error = thrown as RunError;
    }
    const rendered = `${error?.message} ${JSON.stringify(error)} ${String(error?.cause)}`;
    expect(rendered).not.toContain(destination);
    expect(rendered).not.toContain(parent);
    expect(rendered).not.toContain("UNIT_DESTINATION_EXISTS");
  });
});

/**
 * The finalization contract: one same-filesystem `rename(2)`, so the destination goes from absent
 * to complete in a single atomic step with no interruptible intermediate state.
 *
 * Every occupied destination is refused and left untouched, **except** a pre-existing empty
 * directory, which is replaced. That is the accepted contract: an empty directory is not a run
 * unit and holds no evidence bytes.
 */
describe("finalization commits atomically and refuses existing evidence", () => {
  const artifacts = { "unit.json": '{"a":1}\n', "score-input.json": '{"b":2}\n' };

  it("refuses a destination holding an already finalized unit, byte for byte", async () => {
    const parent = scratch();
    const destination = join(parent, "unit-1");
    await finalizeUnit(destination, artifacts);
    const before = readdirSync(destination)
      .sort()
      .map((name) => [name, readFileSync(join(destination, name), "utf8")]);

    await expect(
      finalizeUnitAtBoundary(destination, { "unit.json": '{"a":999}\n' }),
    ).rejects.toThrow(RunError);

    const after = readdirSync(destination)
      .sort()
      .map((name) => [name, readFileSync(join(destination, name), "utf8")]);
    expect(after).toEqual(before);
    expect(readdirSync(parent)).toEqual(["unit-1"]);
  });

  it("refuses a foreign non-empty directory without reading or merging it", async () => {
    const parent = scratch();
    const destination = join(parent, "unit-1");
    mkdirSync(destination);
    writeFileSync(join(destination, "someone-elses.txt"), "keep me\n");

    await expect(finalizeUnitAtBoundary(destination, artifacts)).rejects.toThrow(RunError);

    expect(readdirSync(destination)).toEqual(["someone-elses.txt"]);
    expect(readFileSync(join(destination, "someone-elses.txt"), "utf8")).toBe("keep me\n");
    expect(readdirSync(parent)).toEqual(["unit-1"]);
  });

  it("refuses a destination occupied by a plain file", async () => {
    const parent = scratch();
    const destination = join(parent, "unit-1");
    writeFileSync(destination, "occupied\n");

    await expect(finalizeUnitAtBoundary(destination, artifacts)).rejects.toThrow(RunError);

    expect(readFileSync(destination, "utf8")).toBe("occupied\n");
    expect(readdirSync(parent)).toEqual(["unit-1"]);
  });

  it("refuses a destination occupied by a symlink, without following it", async () => {
    const parent = scratch();
    const destination = join(parent, "unit-1");
    const elsewhere = join(parent, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, destination);

    await expect(finalizeUnitAtBoundary(destination, artifacts)).rejects.toThrow(RunError);

    // Still a symlink, and the directory it points at was never written into.
    expect(lstatSync(destination).isSymbolicLink()).toBe(true);
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("refuses a non-empty destination that appears while the unit is being built", async () => {
    const parent = scratch();
    const destination = join(parent, "unit-1");

    let raced = false;
    await expect(
      finalizeUnitAtBoundary(destination, artifacts, {
        beforeCommit: () => {
          raced = true;
          mkdirSync(destination);
          writeFileSync(join(destination, "theirs.txt"), "keep me\n");
        },
      }),
    ).rejects.toThrow(RunError);

    expect(raced).toBe(true);
    expect(readdirSync(destination)).toEqual(["theirs.txt"]);
    expect(readdirSync(parent)).toEqual(["unit-1"]);
  });

  it("lets exactly one of two writers win the same destination and leaves the winner intact", async () => {
    const parent = scratch();
    const destination = join(parent, "unit-1");
    const rival = { "unit.json": '{"rival":true}\n' };

    // The rival runs to completion inside the first writer's commit window, so the interleaving is
    // fixed rather than timing-dependent. It commits first; a finalized unit is never empty, so the
    // first writer's rename is refused by ENOTEMPTY — a structural guarantee, not a lock.
    let rivalOutcome: string | undefined;
    await expect(
      finalizeUnitAtBoundary(destination, artifacts, {
        beforeCommit: async () => {
          await finalizeUnitAtBoundary(destination, rival);
          rivalOutcome = "committed";
        },
      }),
    ).rejects.toThrow(RunError);

    expect(rivalOutcome).toBe("committed");
    expect(readFileSync(join(destination, "unit.json"), "utf8")).toBe('{"rival":true}\n');
    expect(readdirSync(destination).sort()).toEqual(["index.json", "index.sha256", "unit.json"]);
    expect(readdirSync(parent)).toEqual(["unit-1"]);
  });

  it("leaves nothing behind when the build fails before the commit", async () => {
    const parent = scratch();
    const destination = join(parent, "unit-1");
    await expect(
      finalizeUnitAtBoundary(destination, artifacts, {
        beforeCommit: () => {
          throw new RunError("CANCELLED");
        },
      }),
    ).rejects.toThrow(RunError);
    expect(readdirSync(parent)).toEqual([]);
  });

  /**
   * Approved behaviour. An empty directory is not a run unit and contains no evidence bytes, so
   * replacing it destroys nothing — and it is what lets a run recover unaided from a destination
   * an earlier crash left behind.
   */
  it("replaces a pre-existing empty destination, which holds no evidence", async () => {
    const parent = scratch();
    const destination = join(parent, "unit-1");
    mkdirSync(destination);

    await finalizeUnitAtBoundary(destination, artifacts);

    expect(readdirSync(destination).sort()).toEqual([
      "index.json",
      "index.sha256",
      "score-input.json",
      "unit.json",
    ]);
  });
});

/**
 * The lifecycle seam exists so the signal tests can synchronize deterministically instead of
 * sleeping. It must be completely inert unless its environment variables are set: no file, no
 * output, no delay, and no effect on any decision.
 */
describe("the lifecycle seam is inert by default", () => {
  it("writes nothing when the marker variable is unset", () => {
    const dir = scratch();
    lifecyclePhase("COLLECTING", {});
    lifecyclePhase("TEARDOWN", { WEBRUBRIC_TEST_LIFECYCLE: undefined });
    expect(readdirSync(dir)).toEqual([]);
  });

  it("appends one line per phase when the marker variable is set", () => {
    const dir = scratch();
    const marker = join(dir, "phases");
    lifecyclePhase("COLLECTING", { WEBRUBRIC_TEST_LIFECYCLE: marker });
    lifecyclePhase("COMMITTED", { WEBRUBRIC_TEST_LIFECYCLE: marker });
    expect(readFileSync(marker, "utf8")).toBe("COLLECTING\nCOMMITTED\n");
  });

  it("returns immediately from a gate that is not configured", async () => {
    const started = Date.now();
    await waitForGate("WEBRUBRIC_TEST_TEARDOWN_GATE", {});
    expect(Date.now() - started).toBeLessThan(200);
  });

  it("waits for a configured gate file and returns once it appears", async () => {
    const dir = scratch();
    const gate = join(dir, "release");
    const env = { WEBRUBRIC_TEST_TEARDOWN_GATE: gate };
    const waiting = waitForGate("WEBRUBRIC_TEST_TEARDOWN_GATE", env);
    setTimeout(() => writeFileSync(gate, ""), 50);
    await waiting;
    expect(readdirSync(dir)).toEqual(["release"]);
  });
});
