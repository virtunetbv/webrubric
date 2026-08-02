import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildArtifactIndex, INDEX_FILES } from "../src/evidence/artifact-index.js";
import { buildScoreInput, buildUnitRecord } from "../src/evidence/score-input.js";
import { finalizeUnit } from "../src/evidence/unit-writer.js";
import { runSchemas } from "../src/evidence/run-schema.js";
import { verifyUnit } from "../src/evidence/verify-unit.js";
import { canonicalize } from "../src/hash/jcs.js";
import { loadManifestFromBytes } from "../src/manifest/load.js";
import { environmentFingerprint } from "../src/run/fingerprint.js";
import { VALID_ENV, validManifest } from "./support/manifest.js";

/**
 * Finding 5. Unit integrity — plan §11.2, §19.
 *
 * Finalization claims "finalized **and** valid". `verifyUnit` is the one surface that decides the
 * second half, so every defect class it enumerates is exercised here against a real finalized
 * unit rather than a hand-built directory.
 */

const scratch = (): string => mkdtempSync(join(tmpdir(), "webrubric-verify-"));

const browser = { name: "chromium", version: "999.0.0" };

function artifacts(): Record<string, string> {
  const result = loadManifestFromBytes(new TextEncoder().encode(JSON.stringify(validManifest())), {
    includeHoldout: false,
    env: { ...VALID_ENV },
  });
  const scoreInput = buildScoreInput({
    manifest: result.manifest,
    manifestHash: result.manifestHash,
    schedule: result.schedule,
    label: "candidate",
    unitOrdinal: 1,
    diagnostic: false,
    fixtureHash: "a".repeat(64),
    holdoutHash: null,
    observedDigest: `sha256:${"b".repeat(64)}`,
    fingerprint: environmentFingerprint(result.manifest, browser),
  });
  const unit = buildUnitRecord({
    label: "candidate",
    unitOrdinal: 1,
    diagnostic: false,
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:01:00.000Z",
    samples: result.schedule.samples.map((sample) => ({
      journeyId: sample.journeyId,
      viewportName: sample.viewportName,
      tier: sample.tier,
      stateEffect: sample.stateEffect,
    })),
  });
  return {
    "unit.json": `${JSON.stringify(unit, null, 2)}\n`,
    "score-input.json": `${JSON.stringify(scoreInput, null, 2)}\n`,
  };
}

/** A real finalized unit, produced by the production writer. */
async function finalized(): Promise<string> {
  const destination = join(scratch(), "unit-1");
  await finalizeUnit(destination, artifacts());
  return destination;
}

/** Rewrites `index.json` and its digest so the unit stays self-consistent apart from the edit. */
function rewriteIndex(root: string, entries: unknown): void {
  const serialized = `${JSON.stringify(entries, null, 2)}\n`;
  writeFileSync(join(root, INDEX_FILES.index), serialized);
  const digest = createHash("sha256").update(canonicalize(JSON.parse(serialized))).digest("hex");
  writeFileSync(join(root, INDEX_FILES.digest), `${digest}\n`);
}

describe("unit integrity", () => {
  it("reports no defect for a unit the production writer just finalized", async () => {
    expect(verifyUnit(await finalized())).toEqual([]);
  });

  it("accepts an index re-serialized with different whitespace and member order", async () => {
    const root = await finalized();
    const entries = JSON.parse(readFileSync(join(root, INDEX_FILES.index), "utf8")) as Record<
      string,
      unknown
    >[];
    // Same values, different key order and no pretty-printing. The digest covers the *parsed*
    // index through JCS, so this must still verify — that is what canonicalization buys.
    const reordered = entries.map((entry) => ({
      sha256: entry["sha256"],
      path: entry["path"],
      bytes: entry["bytes"],
    }));
    writeFileSync(join(root, INDEX_FILES.index), JSON.stringify(reordered));
    expect(verifyUnit(root)).toEqual([]);
  });

  describe("the index must describe exactly what is present", () => {
    it("detects an edited artifact", async () => {
      const root = await finalized();
      const path = join(root, "unit.json");
      const original = readFileSync(path, "utf8");
      // Same length, different bytes: only the digest can catch this.
      writeFileSync(path, original.replace("candidate", "candidatE"));
      expect(verifyUnit(root)).toContain("INDEX_DIGEST_MISMATCH");
    });

    it("detects a truncated artifact by both size and digest", async () => {
      const root = await finalized();
      writeFileSync(join(root, "unit.json"), "{");
      const defects = verifyUnit(root);
      expect(defects).toContain("INDEX_BYTES_MISMATCH");
      expect(defects).toContain("INDEX_DIGEST_MISMATCH");
    });

    it("detects a dropped artifact", async () => {
      const root = await finalized();
      rmSync(join(root, "score-input.json"));
      expect(verifyUnit(root)).toContain("INDEX_ENTRY_EXTRA");
    });

    it("detects an added artifact", async () => {
      const root = await finalized();
      writeFileSync(join(root, "extra.json"), "{}\n");
      expect(verifyUnit(root)).toContain("INDEX_ENTRY_MISSING");
    });

    it("detects a duplicated entry", async () => {
      const root = await finalized();
      const entries = JSON.parse(readFileSync(join(root, INDEX_FILES.index), "utf8")) as unknown[];
      rewriteIndex(root, [...entries, entries[0]]);
      expect(verifyUnit(root)).toContain("INDEX_ENTRY_DUPLICATE");
    });

    it("detects entries out of canonical order", async () => {
      const root = await finalized();
      const entries = JSON.parse(readFileSync(join(root, INDEX_FILES.index), "utf8")) as unknown[];
      rewriteIndex(root, [...entries].reverse());
      expect(verifyUnit(root)).toContain("INDEX_ORDER_INVALID");
    });

    it("detects a non-regular artifact without following it", async () => {
      const root = await finalized();
      symlinkSync("/etc/hostname", join(root, "link.json"));
      expect(verifyUnit(root)).toContain("NON_REGULAR_ARTIFACT");
    });
  });

  describe("artifact names are decoded fatally and normalized safely", () => {
    it("refuses a filename that is not valid UTF-8 rather than substituting U+FFFD", async () => {
      const root = await finalized();
      // A lone 0xFF is not valid UTF-8 anywhere. Decoded leniently it becomes U+FFFD, which is a
      // *different* path — the index would then describe a file that does not exist.
      renameSync(join(root, "unit.json"), Buffer.concat([Buffer.from(join(root, "u")), Buffer.from([0xff])]));
      expect(verifyUnit(root)).toContain("ARTIFACT_NAME_INVALID_UTF8");
    });

    it("refuses two names that normalize to the same NFC path", async () => {
      const root = await finalized();
      // Written as escapes on purpose: these must stay two *different* byte sequences that NFC
      // maps to one string. A source-file normalization pass would otherwise quietly merge them
      // and make this test vacuous.
      const precomposed = "caf\u00e9.json";
      const decomposed = "cafe\u0301.json";
      expect(precomposed).not.toBe(decomposed);
      expect(precomposed.normalize("NFC")).toBe(decomposed.normalize("NFC"));

      // Collapsing them would silently drop one artifact from the index.
      writeFileSync(join(root, precomposed), "{}\n");
      writeFileSync(join(root, decomposed), "{}\n");
      expect(verifyUnit(root)).toContain("ARTIFACT_NAME_COLLISION");
    });
  });

  describe("the index and its digest are themselves checked", () => {
    it("reports an unreadable index", () => {
      expect(verifyUnit(scratch())).toEqual(["INDEX_UNREADABLE"]);
    });

    it("rejects an index that is not strict I-JSON", async () => {
      const root = await finalized();
      writeFileSync(join(root, INDEX_FILES.index), '[{"path":"unit.json"},]');
      expect(verifyUnit(root)).toEqual(["INDEX_NOT_IJSON"]);
    });

    /**
     * The cases that separate the strict parser from `JSON.parse`. Decoded leniently, an invalid
     * UTF-8 byte becomes U+FFFD *inside a valid JSON string*, so the index would parse and merely
     * appear to reference a file that does not exist; a duplicate member would silently take its
     * last value. Both must be refused as what they are — a corrupt index.
     */
    it("rejects an invalid UTF-8 byte inside the index", async () => {
      const root = await finalized();
      const body = readFileSync(join(root, INDEX_FILES.index));
      const at = body.indexOf(Buffer.from("unit.json"));
      expect(at).toBeGreaterThan(0);
      writeFileSync(
        join(root, INDEX_FILES.index),
        Buffer.concat([body.subarray(0, at), Buffer.from([0xff]), body.subarray(at)]),
      );
      expect(verifyUnit(root)).toEqual(["INDEX_NOT_IJSON"]);
    });

    it("rejects a duplicate member in the index", async () => {
      const root = await finalized();
      writeFileSync(
        join(root, INDEX_FILES.index),
        `[{"path":"unit.json","path":"other.json","bytes":1,"sha256":"${"a".repeat(64)}"}]`,
      );
      expect(verifyUnit(root)).toEqual(["INDEX_NOT_IJSON"]);
    });

    it("rejects a byte-order mark on the index rather than stripping it", async () => {
      const root = await finalized();
      const body = readFileSync(join(root, INDEX_FILES.index));
      writeFileSync(join(root, INDEX_FILES.index), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]));
      expect(verifyUnit(root)).toEqual(["INDEX_NOT_IJSON"]);
    });

    it("rejects an index that parses but does not match the published schema", async () => {
      const root = await finalized();
      writeFileSync(join(root, INDEX_FILES.index), '[{"path":"unit.json","bytes":-1,"sha256":"x"}]');
      expect(verifyUnit(root)).toEqual(["INDEX_SCHEMA_INVALID"]);
    });

    it("detects a corrupted digest file", async () => {
      const root = await finalized();
      writeFileSync(join(root, INDEX_FILES.digest), `${"0".repeat(64)}\n`);
      expect(verifyUnit(root)).toContain("DIGEST_FILE_MISMATCH");
    });

    it.each([
      ["not a digest at all", "not-a-digest\n"],
      ["no trailing newline", "a".repeat(64)],
      ["CRLF instead of LF", `${"a".repeat(64)}\r\n`],
      ["uppercase hex", `${"A".repeat(64)}\n`],
      ["a second line", `${"a".repeat(64)}\n${"a".repeat(64)}\n`],
      ["leading whitespace", ` ${"a".repeat(64)}\n`],
      ["one digit short", `${"a".repeat(63)}\n`],
    ])("detects a malformed digest file: %s", async (_label, bytes) => {
      const root = await finalized();
      writeFileSync(join(root, INDEX_FILES.digest), bytes);
      expect(verifyUnit(root)).toContain("DIGEST_FILE_MALFORMED");
    });

    it("accepts the exact bytes the writer produces", async () => {
      const root = await finalized();
      const digestFile = readFileSync(join(root, INDEX_FILES.digest), "utf8");
      // The published definition and the written bytes are the same contract.
      expect(runSchemas.indexDigestFile.safeParse(digestFile).success).toBe(true);
      expect(digestFile).toMatch(/^[0-9a-f]{64}\n$/);
      expect(verifyUnit(root)).toEqual([]);
    });

    it("detects a missing digest file", async () => {
      const root = await finalized();
      rmSync(join(root, INDEX_FILES.digest));
      expect(verifyUnit(root)).toContain("DIGEST_FILE_UNREADABLE");
    });

    /**
     * The defect the whole index exists to catch: an artifact edited *and* re-indexed. It is
     * caught here only because the digest file was not also updated — which is exactly the honest
     * limit of the claim. An actor who updates all three files is not detected, and no signature
     * is claimed.
     */
    it("detects an artifact edited together with a recomputed index", async () => {
      const root = await finalized();
      writeFileSync(join(root, "unit.json"), '{"tampered":true}\n');
      writeFileSync(
        join(root, INDEX_FILES.index),
        `${JSON.stringify(buildArtifactIndex(root), null, 2)}\n`,
      );
      expect(verifyUnit(root)).toContain("DIGEST_FILE_MISMATCH");
    });
  });

  describe("the run artifacts must satisfy their own contracts", () => {
    it("rejects a run artifact that is not strict I-JSON", async () => {
      const root = await finalized();
      writeFileSync(join(root, "unit.json"), '{"a":1,"a":2}');
      rewriteIndex(root, buildArtifactIndex(root));
      expect(verifyUnit(root)).toEqual(["ARTIFACT_NOT_IJSON"]);
    });

    it("rejects a run artifact that parses but violates its schema", async () => {
      const root = await finalized();
      const unit = JSON.parse(readFileSync(join(root, "unit.json"), "utf8")) as Record<string, unknown>;
      unit["status"] = "provisional";
      writeFileSync(join(root, "unit.json"), `${JSON.stringify(unit, null, 2)}\n`);
      rewriteIndex(root, buildArtifactIndex(root));
      expect(verifyUnit(root)).toEqual(["ARTIFACT_SCHEMA_INVALID"]);
    });

    it("reports a missing run artifact", async () => {
      const root = await finalized();
      rmSync(join(root, "unit.json"));
      rewriteIndex(root, buildArtifactIndex(root));
      expect(verifyUnit(root)).toEqual(["ARTIFACT_UNREADABLE"]);
    });
  });

  it("forwards no path, artifact content, or parser detail in any defect", async () => {
    const root = await finalized();
    mkdirSync(join(root, "nested"));
    writeFileSync(join(root, "nested", "leak.json"), '{"secret":"correct-horse-battery-staple"}\n');
    const rendered = JSON.stringify(verifyUnit(root));
    expect(rendered).not.toContain("correct-horse-battery-staple");
    expect(rendered).not.toContain(root);
    expect(rendered).not.toContain("nested");
  });
});
