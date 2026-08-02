import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fileTreeHash } from "../src/hash/file-tree.js";
import { ValidationFailure, formatFindings, type ValidationCode } from "../src/manifest/errors.js";
import { loadManifestFromBytes } from "../src/manifest/load.js";
import { isBoundedPath } from "../src/manifest/url.js";
import { REPO_ENTRYPOINT, runEntrypoint } from "./support/entrypoint.js";
import { VALID_ENV, mutate, shortTimeouts, validManifest, writeManifest } from "./support/manifest.js";

/**
 * Regressions for the independent S1 review (H1–H3, M1–M4, L1). Each case here is one the
 * reviewer executed against the frozen candidate and observed being accepted.
 */

const encode = (value: unknown): Uint8Array =>
  new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

function codesFor(value: unknown, includeHoldout = false, env: Record<string, string> = { ...VALID_ENV }): ValidationCode[] {
  try {
    loadManifestFromBytes(encode(value), { includeHoldout, env });
  } catch (error) {
    if (error instanceof ValidationFailure) return error.findings.map((finding) => finding.code);
    throw error;
  }
  throw new Error("expected rejection, but the manifest validated");
}

const makeRoot = () => mkdtempSync(join(tmpdir(), "webrubric-h3-"));

/** H1 — the declarative language must be executable, not merely permissive. */
describe("H1: strict operand grammar", () => {
  it("rejects goto without a path", () => {
    expect(codesFor(mutate((m) => delete m.journeys[1].steps[0].path))).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it("rejects reload carrying path, locator, and value", () => {
    expect(
      codesFor(
        mutate((m) => {
          m.journeys[1].steps[0] = {
            kind: "reload",
            path: "/catalogue",
            locator: { strategy: "text", text: "x" },
            value: { source: "literal", value: "y" },
          };
        }),
      ),
    ).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it("rejects urlMatches without a path", () => {
    expect(codesFor(mutate((m) => (m.journeys[1].assertions[0] = { kind: "urlMatches" })))).toContain(
      "MANIFEST_SCHEMA_INVALID",
    );
  });

  it("rejects a role locator without an accessible name", () => {
    expect(
      codesFor(mutate((m) => (m.journeys[0].assertions[0].locator = { strategy: "role", role: "heading" }))),
    ).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it("rejects a non-role locator carrying the role-only name field", () => {
    expect(
      codesFor(
        mutate((m) => (m.journeys[0].assertions[0].locator = { strategy: "label", text: "Email", name: "x" })),
      ),
    ).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it("rejects a literal credential where a secret reference belongs", () => {
    // Round 2 moved this to the schema layer: auth input operands are secret references only,
    // so a literal credential is now rejected before the consumption check runs.
    expect(
      codesFor(
        mutate((m) => {
          m.auth.steps[2].value = { source: "literal", value: "correct-horse-battery-staple" };
        }),
      ),
    ).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it("rejects a declared auth secret that nothing consumes", () => {
    expect(
      codesFor(mutate((m) => m.auth.secretRefs.push({ envVar: "WEBRUBRIC_UNUSED", sensitivity: "low" }))),
    ).toContain("AUTH_SECRET_UNUSED");
  });

  it("rejects an auth operand referencing an undeclared secret", () => {
    expect(codesFor(mutate((m) => (m.auth.steps[2].value = { source: "secretRef", envVar: "NOT_DECLARED" })))).toContain(
      "AUTH_SECRET_UNDECLARED",
    );
  });

  it("rejects storageState carrying form steps, and form carrying a storage-state reference", () => {
    expect(
      codesFor(
        mutate((m) => {
          m.auth.mode = "storageState";
        }),
      ),
    ).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it("connects snapshot steps to a declared checkpoint id", () => {
    expect(
      codesFor(mutate((m) => m.journeys[1].steps.push({ kind: "snapshot", checkpointId: "not-declared" }))),
    ).toContain("SNAPSHOT_CHECKPOINT_UNDECLARED");
  });
});

/** H2 — control characters the URL parser normalizes into another origin. */
describe("H2: the URL boundary", () => {
  const CONTROL_PATHS = [
    `/${String.fromCharCode(10)}/external.example/x`,
    `/${String.fromCharCode(9)}/external.example/x`,
    `/${String.fromCharCode(13)}/external.example/x`,
  ];

  it.each(CONTROL_PATHS)("rejects %j lexically, which Node resolves cross-origin", (path) => {
    // The reviewer's reproduction: Node turns each of these into another origin.
    expect(new URL(path, "https://app.example/").origin).toBe("https://external.example");
    expect(isBoundedPath(path)).toBe(false);
  });

  it("rejects every C0 control and DEL in a bounded path", () => {
    for (const code of [...Array.from({ length: 32 }, (_, i) => i), 127]) {
      expect(isBoundedPath(`/a${String.fromCharCode(code)}b`), `code ${code}`).toBe(false);
    }
  });

  it("still accepts ordinary paths", () => {
    for (const path of ["/", "/healthz", "/a/b/c", "/items/42", "/a%20b"]) {
      expect(isBoundedPath(path), path).toBe(true);
    }
  });
});

/** H3 — containment and identity of fileTreeHash. */
describe("H3: fileTreeHash containment", () => {
  it("rejects a symlinked root rather than following it", () => {
    const real = makeRoot();
    writeFileSync(join(real, "outside"), "x");
    const parent = makeRoot();
    const link = join(parent, "root-link");
    symlinkSync(real, link);
    expect(() => fileTreeHash(link)).toThrow(/NON_DIRECTORY_ROOT/);
  });

  it("rejects a non-directory root", () => {
    const root = makeRoot();
    const file = join(root, "f");
    writeFileSync(file, "x");
    expect(() => fileTreeHash(file)).toThrow(/NON_DIRECTORY_ROOT/);
  });

  it("rejects an excluded holdout symlink instead of silently skipping it", () => {
    const outside = makeRoot();
    writeFileSync(join(outside, "secret"), "x");
    const root = makeRoot();
    writeFileSync(join(root, "manifest.json"), "{}");
    symlinkSync(outside, join(root, "holdout"));
    expect(() => fileTreeHash(root, { exclude: ["holdout"] })).toThrow(/NON_REGULAR_ENTRY/);
  });

  it("rejects NFC-equivalent directory names even when the child filenames differ", () => {
    const root = makeRoot();
    mkdirSync(join(root, "é"));
    writeFileSync(join(root, "é", "a"), "a");
    mkdirSync(join(root, "é"));
    writeFileSync(join(root, "é", "b"), "b");
    expect(() => fileTreeHash(root)).toThrow(/NORMALIZATION_COLLISION/);
  });

  it("still hashes an ordinary nested tree and keeps empty directories record-free", () => {
    const withEmpty = makeRoot();
    writeFileSync(join(withEmpty, "f"), "x");
    mkdirSync(join(withEmpty, "empty-dir"));
    const withoutEmpty = makeRoot();
    writeFileSync(join(withoutEmpty, "f"), "x");
    expect(fileTreeHash(withEmpty)).toBe(fileTreeHash(withoutEmpty));
  });
});

/** M1 — formula and checkpoint domains. */
describe("M1: formula domains", () => {
  it("rejects duplicate and unsorted prepared-state pointers", () => {
    expect(codesFor(mutate((m) => (m.target.preparedState.probe.pointers = ["/a", "/a"])))).toContain(
      "POINTERS_NOT_CANONICAL",
    );
    expect(codesFor(mutate((m) => (m.target.preparedState.probe.pointers = ["/b", "/a"])))).toContain(
      "POINTERS_NOT_CANONICAL",
    );
  });

  it("rejects a budget metric outside the approved set", () => {
    expect(codesFor(mutate((m) => (m.budgets[0].metric = "transferBytes")))).toContain(
      "MANIFEST_SCHEMA_INVALID",
    );
  });

  it("rejects duplicate (viewport, metric) budgets", () => {
    expect(codesFor(mutate((m) => m.budgets.push({ ...m.budgets[0] })))).toContain("BUDGET_DUPLICATE");
  });

  it("rejects duplicate checkpoint ids", () => {
    expect(
      codesFor(mutate((m) => m.journeys[1].checkpoints.push({ ...m.journeys[1].checkpoints[0] }))),
    ).toContain("CHECKPOINT_ID_DUPLICATE");
  });

  it("accepts an empty checkpoint list when neither D3 nor D5 is applicable", () => {
    const manifest = mutate((m) => {
      for (const entry of m.applicability) {
        if (entry.dimension === "D3" || entry.dimension === "D5") {
          entry.applicable = false;
          entry.reason = "not required at v1";
        }
      }
      for (const journey of m.journeys) {
        journey.checkpoints = [];
        journey.steps = journey.steps.filter((step: { kind: string }) => step.kind !== "snapshot");
        journey.assertions = journey.assertions.filter(
          (assertion: { kind: string }) => assertion.kind !== "dataIntegrity",
        );
      }
    });
    expect(() => loadManifestFromBytes(encode(manifest), { includeHoldout: false, env: { ...VALID_ENV } })).not.toThrow();
  });

  it("requires a checkpoint on every scored sample when D3 or D5 applies", () => {
    expect(codesFor(mutate((m) => (m.journeys[1].checkpoints = [])))).toContain("CHECKPOINTS_REQUIRED");
  });
});

/** M2 — safe identifiers and output framing. */
describe("M2: identifier grammar and output framing", () => {
  it("rejects a traversing rubric version, not just a traversing rubric id", () => {
    expect(codesFor(mutate((m) => (m.rubric.version = "../../candidate/rubric")))).toContain(
      "MANIFEST_SCHEMA_INVALID",
    );
    expect(codesFor(mutate((m) => (m.rubric.id = "../../candidate/rubric")))).toContain(
      "MANIFEST_SCHEMA_INVALID",
    );
  });

  it("accepts practical version strings", () => {
    for (const version of ["1", "1.0.0", "2.1.0-rc.1", "1.0.0+build7"]) {
      const accepted = () =>
        loadManifestFromBytes(encode(mutate((m) => (m.rubric.version = version))), {
          includeHoldout: false,
          env: { ...VALID_ENV },
        });
      expect(accepted, version).not.toThrow();
    }
  });

  it("rejects a journey id carrying a newline, which forged an extra output line", () => {
    expect(
      codesFor(mutate((m) => (m.journeys[1].id = "browse\nERROR FORGED host=internal.example"))),
    ).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it("cannot emit more lines than findings", () => {
    const rendered = formatFindings([
      { code: "SCHEDULE_MULTIPLE_MUTATORS", journeyId: "a", viewportName: "b" },
      { code: "APPLICABILITY_FLOOR" },
    ]);
    expect(rendered.split("\n")).toHaveLength(2);
  });
});

/** M3 — the secret lookup. */
describe("M3: secret environment lookup", () => {
  const withSecretName = (envVar: string) =>
    mutate((m) => {
      m.auth.secretRefs = [{ envVar, sensitivity: "high" }];
      m.auth.steps[1].value = { source: "secretRef", envVar };
    });

  it("rejects an unset secret named __proto__ instead of reading the inherited object", () => {
    // Reviewer reproduction: process.env["__proto__"] is an inherited object whose length is
    // undefined, so neither absence nor `< 8` was detected.
    const codes = codesFor(withSecretName("__proto__"), false, {});
    expect(codes.some((code) => code === "SECRET_ABSENT" || code === "MANIFEST_SCHEMA_INVALID")).toBe(true);
  });

  it("rejects an inherited environment name", () => {
    const codes = codesFor(withSecretName("VALID_NAME"), false, Object.create({ VALID_NAME: "inherited-value" }));
    expect(codes).toContain("SECRET_ABSENT");
  });

  it("rejects a malformed environment variable name", () => {
    for (const envVar of ["9BAD", "has-dash", "has space", ""]) {
      expect(codesFor(withSecretName(envVar)), envVar).toContain("MANIFEST_SCHEMA_INVALID");
    }
  });

  it("rejects duplicate secret declarations", () => {
    expect(
      codesFor(mutate((m) => m.auth.secretRefs.push({ ...m.auth.secretRefs[0] }))),
    ).toContain("SECRET_DECLARATION_DUPLICATE");
  });

  it("rejects a short secret and accepts a valid one, without printing either", () => {
    expect(codesFor(validManifest(), false, { WEBRUBRIC_TEST_PASSWORD: "short" })).toContain("SECRET_TOO_SHORT");
    expect(() =>
      loadManifestFromBytes(encode(validManifest()), { includeHoldout: false, env: { ...VALID_ENV } }),
    ).not.toThrow();
  });
});

/** M4 — per-command option strictness. */
describe("M4: per-command options at the installed entrypoint", () => {
  const cli = (args: readonly string[]) => runEntrypoint(REPO_ENTRYPOINT, { args, env: { ...VALID_ENV } });

  it.each([
    ["doctor", ["doctor", "--manifest", "/x"]],
    ["doctor", ["doctor", "--include-holdout"]],
    ["validate", ["validate", "--manifest", "/x", "--base-url", "https://a.example/"]],
    ["validate", ["validate", "--manifest", "/x", "--unit-ordinal", "1"]],
    ["run", ["run", "--manifest", "/x", "--base-url", "https://a.example/", "--label", "l", "--out", "/o", "--unit-ordinal", "1", "--bogus-option"]],
  ])("rejects an option %s does not accept", async (_command, args) => {
    const result = await cli(args);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("usage:");
  });

  it("rejects a duplicated option", async () => {
    const result = await cli(["validate", "--manifest", "/x", "--manifest", "/y"]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("usage:");
  });

  it("preserves the S0 doctor surface", async () => {
    const result = await cli(["doctor"]);
    expect(result.code).toBe(3);
    expect(result.stdout).toContain("playwright-version");
  });
});

/** H2 — the preflight must actually execute the same-origin resolver. */
describe("H2: run preflight resolves every path-bearing operand", () => {
  const cli = (args: readonly string[]) => runEntrypoint(REPO_ENTRYPOINT, { args, env: { ...VALID_ENV } });

  const runArgs = (manifestPath: string) => [
    "run",
    "--manifest",
    manifestPath,
    "--base-url",
    "https://app.example/",
    "--label",
    "candidate",
    "--out",
    "/tmp/webrubric-unused",
    "--unit-ordinal",
    "1",
  ];

  it("passes the same-origin preflight and proceeds to collection", async () => {
    // Every path resolved same-origin, so preflight did not reject; the failure that follows is
    // the unreachable target, which is exit 4 rather than the exit 3 of a manifest error.
    const result = await cli(runArgs(writeManifest(shortTimeouts(validManifest()))));
    expect(result.code).toBe(4);
    expect(result.stderr).toBe("ERROR READINESS_TIMEOUT\n");
  });
});
