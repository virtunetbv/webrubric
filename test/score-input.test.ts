import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalize } from "../src/hash/jcs.js";
import { buildScoreInput, buildUnitRecord, RUN_SCHEMA_VERSION } from "../src/evidence/score-input.js";
import { environmentFingerprint } from "../src/run/fingerprint.js";
import { runSchemas, runJsonSchemas } from "../src/evidence/run-schema.js";
import { loadManifestFromBytes } from "../src/manifest/load.js";
import { REPO_ROOT } from "./support/entrypoint.js";
import { VALID_ENV, validManifest } from "./support/manifest.js";

/**
 * `score-input.json` and `unit.json` — plan §11.2. `score` must be able to recover everything it
 * needs from the unit alone, with the manifest absent from the filesystem.
 */

const loaded = (includeHoldout = false) =>
  loadManifestFromBytes(new TextEncoder().encode(JSON.stringify(validManifest())), {
    includeHoldout,
    env: { ...VALID_ENV },
  });

const CONTEXT: {
  label: string;
  unitOrdinal: number;
  diagnostic: boolean;
  fixtureHash: string;
  holdoutHash: string | null;
  observedDigest: string;
  browser: { name: string; version: string };
} = {
  label: "candidate",
  unitOrdinal: 2,
  diagnostic: false,
  fixtureHash: "a".repeat(64),
  holdoutHash: null,
  observedDigest: `sha256:${"b".repeat(64)}`,
  browser: { name: "chromium", version: "999.0.0" },
};

function scoreInputFor(includeHoldout = false, overrides: Partial<typeof CONTEXT> = {}) {
  const result = loaded(includeHoldout);
  return buildScoreInput({
    manifest: result.manifest,
    manifestHash: result.manifestHash,
    schedule: result.schedule,
    ...CONTEXT,
    ...overrides,
    fingerprint: environmentFingerprint(result.manifest, CONTEXT.browser),
  });
}

describe("score-input.json", () => {
  it("is self-sufficient: budgets, weights, applicability, viewports, identity, schedule", () => {
    const input = scoreInputFor();
    expect(input.schemaVersion).toBe(RUN_SCHEMA_VERSION);
    expect(input.appId).toBe("acme-storefront");
    expect(input.manifestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(input.budgets.map((b) => `${b.viewport}:${b.metric}`)).toEqual([
      "desktop:totalBytes",
      "mobile:totalBytes",
    ]);
    expect(input.journeys.find((j) => j.id === "browse-catalogue")?.weightMilli).toBe(600);
    expect(input.applicability.filter((a) => a.applicable).map((a) => a.dimension)).toEqual([
      "D1",
      "D2",
      "D3",
      "D4",
    ]);
    expect(input.viewports.map((v) => v.name)).toEqual(["desktop", "mobile"]);
    expect(input.runUnits.required).toBe(3);
    expect(input.unitOrdinal).toBe(2);
    expect(input.preparedState.expectedDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(input.preparedState.observedDigest).toBe(CONTEXT.observedDigest);
    expect(input.selectedSchedule.map((s) => `${s.journeyId}@${s.viewportName}`)).toEqual([
      "gate-home-loads@desktop",
      "browse-catalogue@desktop",
      "browse-catalogue@mobile",
      "place-order@desktop",
    ]);
    expect(input.environmentFingerprint.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(input.diagnostic).toBe(false);
  });

  it("carries no target location, no secret value, and no app-derived string", () => {
    const serialized = JSON.stringify(scoreInputFor());
    for (const forbidden of [
      "http://",
      "https://app",
      "127.0.0.1",
      "correct-horse-battery-staple",
      "buyer@example.test",
      "Order confirmed",
    ]) {
      expect(serialized, forbidden).not.toContain(forbidden);
    }
  });

  it("uses the null holdout sentinel when excluded and a real hash when included", () => {
    const excluded = scoreInputFor(false);
    expect(excluded.holdoutMode).toBe("excluded");
    expect(excluded.holdoutHash).toBeNull();
    expect(excluded.selectedSchedule.some((s) => s.tier === "holdout")).toBe(false);

    const included = scoreInputFor(true, { holdoutHash: "c".repeat(64) });
    expect(included.holdoutMode).toBe("included");
    expect(included.holdoutHash).toBe("c".repeat(64));
    expect(included.selectedSchedule.some((s) => s.tier === "holdout")).toBe(true);
  });

  it("emits no derived value: no dimension score, gate verdict, stability, or comparison", () => {
    // `applicability[].dimension` is a required §11.2 field and is expected. What must be absent
    // is anything *derived* — those belong to S4/S5, and `run` never judges (§6.1).
    const serialized = JSON.stringify(scoreInputFor());
    for (const forbidden of [
      "dimensionValue",
      "subscore",
      "aggregate",
      "stability",
      "verdict",
      "comparisonEligible",
      "regression",
      "improvement",
      "gateVerdict",
      "rubricDefinitionHash",
      "scoreAlgorithmVersion",
    ]) {
      expect(serialized, forbidden).not.toContain(forbidden);
    }
  });

  it("validates against the run schema and canonicalizes", () => {
    const input = scoreInputFor();
    expect(runSchemas.scoreInput.safeParse(input).success).toBe(true);
    expect(() => canonicalize(input as never)).not.toThrow();
  });
});

describe("unit.json", () => {
  it("records status, label, ordinal, timestamps, and per-sample identity only", () => {
    const result = loaded();
    const unit = buildUnitRecord({
      label: "candidate",
      unitOrdinal: 2,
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
    expect(unit.status).toBe("finalized");
    expect(unit.samples).toHaveLength(4);
    expect(runSchemas.unit.safeParse(unit).success).toBe(true);
    const serialized = JSON.stringify(unit);
    expect(serialized).not.toContain("http");
    expect(serialized).not.toContain("correct-horse-battery-staple");
  });
});

describe("the published run schema artifact", () => {
  it("is byte-identical to what the Zod source of truth generates", () => {
    const expected = `${JSON.stringify(runJsonSchemas(), null, 2)}\n`;
    const actual = readFileSync(join(REPO_ROOT, "schema", "run.v1.schema.json"), "utf8");
    expect(actual).toBe(expected);
  });

  /**
   * A consumer that validates a finalized unit must have a definition for **every** artifact it
   * will find there. `index.sha256` was previously written by production but absent from the
   * published contract, so the complete unit could not be validated from the package alone.
   */
  it("defines all four finalized artifacts", () => {
    const published = runJsonSchemas()["$defs"] as Record<string, unknown>;
    expect(Object.keys(published).sort()).toEqual([
      "index.json",
      "index.sha256",
      "score-input.json",
      "unit.json",
    ]);
  });

  it("pins index.sha256 to exactly 64 lowercase hex digits and one LF", () => {
    const published = (runJsonSchemas()["$defs"] as Record<string, { pattern?: string }>)[
      "index.sha256"
    ];
    expect(published?.pattern).toBe("^[0-9a-f]{64}\\n$");

    const digest = "a".repeat(64);
    expect(runSchemas.indexDigestFile.safeParse(`${digest}\n`).success).toBe(true);

    for (const [label, bytes] of [
      ["no trailing newline", digest],
      ["CRLF", `${digest}\r\n`],
      ["uppercase", `${"A".repeat(64)}\n`],
      ["a second line", `${digest}\n${digest}\n`],
      ["leading space", ` ${digest}\n`],
      ["trailing space", `${digest} \n`],
      ["too short", `${"a".repeat(63)}\n`],
      ["too long", `${"a".repeat(65)}\n`],
      ["non-hex", `${"g".repeat(64)}\n`],
      ["empty", ""],
    ] as const) {
      expect(runSchemas.indexDigestFile.safeParse(bytes).success, label).toBe(false);
    }
  });
});
