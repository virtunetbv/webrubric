import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ValidationFailure, type ValidationCode } from "../src/manifest/errors.js";
import { loadManifestFromBytes } from "../src/manifest/load.js";
import { MANIFEST_SCHEMA_ID, manifestJsonSchema } from "../src/manifest/schema.js";
import { REPO_ROOT } from "./support/entrypoint.js";
import { VALID_ENV, mutate } from "./support/manifest.js";

const load = (value: unknown) =>
  loadManifestFromBytes(new TextEncoder().encode(JSON.stringify(value)), {
    includeHoldout: false,
    env: { ...VALID_ENV },
  });

function codesFor(value: unknown): ValidationCode[] {
  try {
    load(value);
  } catch (error) {
    if (error instanceof ValidationFailure) return error.findings.map((f) => f.code);
    throw error;
  }
  throw new Error("expected rejection, but the manifest validated");
}

/**
 * The Zod schema is the single source of truth and `schema/manifest.v1.schema.json` is generated
 * from it. This is the gate that stops the published artifact drifting from the validator that
 * actually runs — the failure mode §7 exists to prevent (D6).
 */
describe("the published schema artifact", () => {
  it("is byte-identical to what the Zod source of truth generates", () => {
    const expected = `${JSON.stringify(
      { $id: MANIFEST_SCHEMA_ID, title: "WebRubric manifest v1", ...manifestJsonSchema() },
      null,
      2,
    )}\n`;
    const actual = readFileSync(join(REPO_ROOT, "schema", "manifest.v1.schema.json"), "utf8");
    expect(actual).toBe(expected);
  });

  it("publishes the closed-object contract the manifest depends on", () => {
    const schema = manifestJsonSchema() as { additionalProperties?: unknown; required?: string[] };
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toContain("dataClass");
    expect(schema.required).toContain("runUnits");
  });

  /**
   * L1: the emitted identifier patterns must be the complete grammar, not a broader
   * approximation with the real rule hidden in a runtime refinement. An artifact-only consumer
   * and the runtime must agree on every case below.
   */
  it("emits identifier patterns that agree with the runtime for every case", () => {
    const schema = manifestJsonSchema() as {
      properties: { appId: { pattern: string }; rubric: { properties: { version: { pattern: string } } } };
    };
    const appId = new RegExp(schema.properties.appId.pattern, "u");
    const version = new RegExp(schema.properties.rubric.properties.version.pattern, "u");

    // Repeated separators are ordinary identifiers, accepted by both.
    for (const value of ["a--b", "a__b", "acme-storefront", "a.b.c"]) {
      expect(appId.test(value), value).toBe(true);
      expect(() => load(mutate((m) => (m.appId = value)))).not.toThrow();
    }
    // Traversal is rejected by both.
    for (const value of ["..", "a..b", "../candidate"]) {
      expect(appId.test(value), value).toBe(false);
      expect(codesFor(mutate((m) => (m.appId = value)))).toContain("MANIFEST_SCHEMA_INVALID");
    }
    // Practical versions accepted by both; traversal rejected by both.
    for (const value of ["1", "1.0.0", "2.1.0-rc.1", "1.0.0+build7"]) {
      expect(version.test(value), value).toBe(true);
      expect(() => load(mutate((m) => (m.rubric.version = value)))).not.toThrow();
    }
    for (const value of ["../../candidate/rubric", "1..0"]) {
      expect(version.test(value), value).toBe(false);
      expect(codesFor(mutate((m) => (m.rubric.version = value)))).toContain("MANIFEST_SCHEMA_INVALID");
    }
  });
});
