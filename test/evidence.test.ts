import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalize } from "../src/hash/jcs.js";
import { buildArtifactIndex, validateArtifactIndex, INDEX_FILES } from "../src/evidence/artifact-index.js";
import { createScrubber, scrubValue } from "../src/evidence/scrub.js";
import { finalizeUnit, UnitWriteError } from "../src/evidence/unit-writer.js";

/**
 * Evidence persistence — plan §11.2 and §14.1. Atomic finalization, the artifact index, and the
 * secret scrubber are pure filesystem and string work, exercisable without a browser.
 */

const scratch = () => mkdtempSync(join(tmpdir(), "webrubric-evidence-"));

const ARTIFACTS = {
  "unit.json": '{"status":"finalized"}\n',
  "score-input.json": '{"appId":"acme"}\n',
};

describe("secret scrubbing", () => {
  it("replaces every declared secret exactly, in decreasing length order", () => {
    const scrub = createScrubber(["horse", "correct-horse-battery-staple"]);
    // The longer secret must be replaced first, or its prefix would be eaten by the shorter one.
    expect(scrub("value=correct-horse-battery-staple end")).toBe("value=[REDACTED] end");
    expect(scrub("a horse walks")).toBe("a [REDACTED] walks");
  });

  it("replaces every occurrence, not just the first", () => {
    const scrub = createScrubber(["s3cret-value"]);
    expect(scrub("s3cret-value and s3cret-value")).toBe("[REDACTED] and [REDACTED]");
  });

  it("leaves ordinary text untouched and tolerates an empty secret set", () => {
    expect(createScrubber([])("nothing to do")).toBe("nothing to do");
    expect(createScrubber(["absent"])("nothing to do")).toBe("nothing to do");
  });

  it("scrubs recursively through objects, arrays, and object keys", () => {
    const scrub = createScrubber(["s3cret-value"]);
    const cleaned = scrubValue({ "k-s3cret-value": ["s3cret-value", { deep: "x s3cret-value" }] }, scrub);
    expect(JSON.stringify(cleaned)).not.toContain("s3cret-value");
    expect(JSON.stringify(cleaned)).toContain("[REDACTED]");
  });
});

describe("artifact index", () => {
  it("lists every regular artifact except the index files, byte-wise ascending and NFC", () => {
    const dir = scratch();
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, "unit.json"), "{}\n");
    writeFileSync(join(dir, "score-input.json"), "{}\n");
    writeFileSync(join(dir, "nested", "b.json"), "{}\n");
    writeFileSync(join(dir, INDEX_FILES.index), "[]\n");
    writeFileSync(join(dir, INDEX_FILES.digest), "x\n");

    const index = buildArtifactIndex(dir);
    expect(index.map((entry) => entry.path)).toEqual(["nested/b.json", "score-input.json", "unit.json"]);
    for (const entry of index) {
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.bytes).toBeGreaterThan(0);
      expect(entry.path.normalize("NFC")).toBe(entry.path);
    }
  });

  it("rejects a symlink or other non-regular artifact", () => {
    const dir = scratch();
    writeFileSync(join(dir, "unit.json"), "{}\n");
    symlinkSync(join(dir, "unit.json"), join(dir, "link.json"));
    expect(() => buildArtifactIndex(dir)).toThrow(/NON_REGULAR_ARTIFACT/);
  });

  it("validates a correct index and rejects each defect class", () => {
    const dir = scratch();
    writeFileSync(join(dir, "unit.json"), "{}\n");
    writeFileSync(join(dir, "score-input.json"), "{}\n");
    const good = buildArtifactIndex(dir);
    expect(validateArtifactIndex(dir, good)).toEqual([]);

    // missing
    expect(validateArtifactIndex(dir, good.slice(1))).toContain("INDEX_ENTRY_MISSING");
    // extra
    expect(
      validateArtifactIndex(dir, [...good, { path: "ghost.json", bytes: 1, sha256: "0".repeat(64) }]),
    ).toContain("INDEX_ENTRY_EXTRA");
    // duplicate
    expect(validateArtifactIndex(dir, [good[0]!, ...good])).toContain("INDEX_ENTRY_DUPLICATE");
    // out of order
    expect(validateArtifactIndex(dir, [...good].reverse())).toContain("INDEX_ORDER_INVALID");
    // non-NFC path
    const decomposed = good.map((entry) => ({ ...entry, path: `é-${entry.path}` }));
    expect(validateArtifactIndex(dir, decomposed)).toContain("INDEX_PATH_NOT_NFC");
    // wrong digest
    expect(
      validateArtifactIndex(dir, good.map((entry) => ({ ...entry, sha256: "0".repeat(64) }))),
    ).toContain("INDEX_DIGEST_MISMATCH");
    // wrong byte count
    expect(validateArtifactIndex(dir, good.map((entry) => ({ ...entry, bytes: 999 })))).toContain(
      "INDEX_BYTES_MISMATCH",
    );
  });
});

describe("atomic finalization", () => {
  it("creates the unit by one rename into an absent path, leaving no temporary behind", async () => {
    const parent = scratch();
    const unit = join(parent, "unit-1");
    await finalizeUnit(unit, ARTIFACTS);

    expect(existsSync(unit)).toBe(true);
    expect(readdirSync(unit).sort()).toEqual([
      "index.json",
      "index.sha256",
      "score-input.json",
      "unit.json",
    ]);
    // The temporary sibling is gone: only the finalized directory remains under the parent.
    expect(readdirSync(parent)).toEqual(["unit-1"]);
  });

  it("writes an index whose digest is the hex SHA-256 of JCS over the parsed index", async () => {
    const parent = scratch();
    const unit = join(parent, "unit-1");
    await finalizeUnit(unit, ARTIFACTS);

    const parsed = JSON.parse(readFileSync(join(unit, "index.json"), "utf8"));
    const digest = readFileSync(join(unit, "index.sha256"), "utf8").trim();
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    const { createHash } = await import("node:crypto");
    expect(digest).toBe(createHash("sha256").update(canonicalize(parsed)).digest("hex"));
    expect(validateArtifactIndex(unit, parsed)).toEqual([]);
  });

  it("refuses a destination that already exists", async () => {
    const parent = scratch();
    const unit = join(parent, "unit-1");
    await finalizeUnit(unit, ARTIFACTS);
    await expect(finalizeUnit(unit, ARTIFACTS)).rejects.toThrow(UnitWriteError);
    // The pre-existing unit is untouched and no temporary sibling was left behind.
    expect(readdirSync(parent)).toEqual(["unit-1"]);
  });

  it("leaves nothing finalized and no temporary behind when writing fails", async () => {
    const parent = scratch();
    const unit = join(parent, "unit-1");
    await expect(
      finalizeUnit(unit, ARTIFACTS, {
        beforeCommit: () => {
          throw new Error("induced failure");
        },
      }),
    ).rejects.toThrow();
    expect(existsSync(unit)).toBe(false);
    expect(readdirSync(parent)).toEqual([]);
  });

  it("puts the temporary in the same parent, so the commit is a same-filesystem rename", async () => {
    const parent = scratch();
    const unit = join(parent, "unit-1");
    let observed: string | undefined;
    await finalizeUnit(unit, ARTIFACTS, {
      beforeCommit: (temporaryDir) => {
        observed = temporaryDir;
      },
    });
    expect(observed).toBeDefined();
    expect(join(observed as string, "..")).toBe(join(unit, ".."));
  });
});
