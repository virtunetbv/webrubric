import { describe, expect, it } from "vitest";
import { ValidationFailure, type ValidationCode } from "../src/manifest/errors.js";
import { loadManifestFromBytes } from "../src/manifest/load.js";
import { REPO_ENTRYPOINT, runEntrypoint } from "./support/entrypoint.js";
import { VALID_ENV, mutate, shortTimeouts, validManifest, writeManifest } from "./support/manifest.js";

/**
 * Regressions for the round-1 remediation review (H1, M1–M4, L1–L2). Each case here is one the
 * reviewer executed against the round-1 candidate and observed being accepted.
 */

const encode = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

function codesFor(value: unknown, env: Record<string, string> = { ...VALID_ENV }): ValidationCode[] {
  try {
    loadManifestFromBytes(encode(value), { includeHoldout: false, env });
  } catch (error) {
    if (error instanceof ValidationFailure) return error.findings.map((finding) => finding.code);
    throw error;
  }
  throw new Error("expected rejection, but the manifest validated");
}

/** H1 — auth and journey domains must not share one step or value union. */
describe("H1: separated auth and journey domains", () => {
  it("rejects a journey step referencing a secret", () => {
    expect(
      codesFor(
        mutate((m) => {
          m.journeys[1].steps.push({
            kind: "fill",
            locator: { strategy: "label", text: "Search" },
            value: { source: "secretRef", envVar: "UNDECLARED_SECRET" },
          });
        }),
      ),
    ).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it("rejects a literal auth credential even while another declared secret stays consumed", () => {
    expect(
      codesFor(
        mutate((m) => {
          // The username operand becomes a literal; the password secret remains consumed.
          m.auth.steps[1].value = { source: "literal", value: "buyer@example.test" };
        }),
      ),
    ).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it("rejects a snapshot step inside auth, which has no checkpoint domain", () => {
    expect(
      codesFor(mutate((m) => m.auth.steps.push({ kind: "snapshot", checkpointId: "signed-in" }))),
    ).toContain("MANIFEST_SCHEMA_INVALID");
  });
});

/** M1 — declared checkpoints must be produced, exactly once, and bound to the final state. */
describe("M1: produced checkpoint identity", () => {
  it("rejects a declared checkpoint that no snapshot produces", () => {
    expect(
      codesFor(mutate((m) => m.journeys[1].checkpoints.push({ id: "never-produced" }))),
    ).toContain("CHECKPOINT_NOT_PRODUCED");
  });

  it("rejects two snapshots producing one checkpoint", () => {
    expect(
      codesFor(
        mutate((m) => {
          const journey = m.journeys[1];
          journey.steps.splice(journey.steps.length - 1, 0, {
            kind: "snapshot",
            checkpointId: journey.checkpoints[0].id,
          });
        }),
      ),
    ).toContain("CHECKPOINT_PRODUCED_TWICE");
  });

  it("requires the last step of a scored journey to be a snapshot when D3 or D5 applies", () => {
    expect(
      codesFor(
        mutate((m) => {
          const journey = m.journeys[1];
          journey.steps.push({ kind: "reload" });
        }),
      ),
    ).toContain("FINAL_SNAPSHOT_REQUIRED");
  });

  it("rejects dataIntegrity naming the final snapshot, which is vacuous", () => {
    expect(
      codesFor(
        mutate((m) => {
          const journey = m.journeys.find((j: { id: string }) => j.id === "place-order");
          const finalId = journey.steps.at(-1).checkpointId;
          journey.assertions.find((a: { kind: string }) => a.kind === "dataIntegrity").checkpointId = finalId;
        }),
      ),
    ).toContain("DATA_INTEGRITY_SOURCE_INVALID");
  });

  it("still accepts an empty checkpoint list when neither D3 nor D5 applies", () => {
    const manifest = mutate((m) => {
      for (const entry of m.applicability) {
        if (entry.dimension === "D3" || entry.dimension === "D5") {
          entry.applicable = false;
          entry.reason = "not required at v1";
        }
      }
      for (const journey of m.journeys) {
        journey.checkpoints = [];
        journey.steps = journey.steps.filter((s: { kind: string }) => s.kind !== "snapshot");
        journey.assertions = journey.assertions.filter((a: { kind: string }) => a.kind !== "dataIntegrity");
      }
    });
    expect(() => loadManifestFromBytes(encode(manifest), { includeHoldout: false, env: { ...VALID_ENV } })).not.toThrow();
  });
});

/** M2 — httpStatusIn must select a request and enter the URL boundary. */
describe("M2: httpStatusIn request selection", () => {
  it("rejects a statuses-only httpStatusIn", () => {
    expect(
      codesFor(mutate((m) => m.journeys[1].assertions.push({ kind: "httpStatusIn", statuses: [200] }))),
    ).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it("applies the bounded-path grammar to its path", () => {
    expect(
      codesFor(
        mutate((m) =>
          m.journeys[1].assertions.push({
            kind: "httpStatusIn",
            path: "//external.example/x",
            statuses: [200],
          }),
        ),
      ),
    ).toContain("MANIFEST_PATH_INVALID");
  });
});

/** M3 — derived operand contracts must be executable and practical. */
describe("M3: derived operand contracts", () => {
  it("rejects waitForResponseIdle with idleMs greater than timeoutMs", () => {
    expect(
      codesFor(
        mutate((m) => {
          const journey = m.journeys[1];
          journey.steps.splice(1, 0, { kind: "waitForResponseIdle", idleMs: 5000, timeoutMs: 1000 });
        }),
      ),
    ).toContain("RESPONSE_IDLE_WINDOW_INVALID");
  });

  it("accepts common key chords that the identifier grammar rejected", () => {
    for (const key of ["Control+A", "Shift+Tab", " ", "Enter", "ArrowLeft", "a"]) {
      const manifest = mutate((m) => {
        const journey = m.journeys[1];
        journey.steps.splice(1, 0, {
          kind: "press",
          locator: { strategy: "testId", testId: "search" },
          key,
        });
      });
      const accepted = () =>
        loadManifestFromBytes(encode(manifest), { includeHoldout: false, env: { ...VALID_ENV } });
      expect(accepted, JSON.stringify(key)).not.toThrow();
    }
  });

  it("rejects malformed keys", () => {
    for (const key of ["", "Control+", `a${String.fromCharCode(10)}b`, "Ctrl+A"]) {
      const manifest = mutate((m) => {
        const journey = m.journeys[1];
        journey.steps.splice(1, 0, {
          kind: "press",
          locator: { strategy: "testId", testId: "search" },
          key,
        });
      });
      expect(codesFor(manifest), JSON.stringify(key)).toContain("MANIFEST_SCHEMA_INVALID");
    }
  });

  it("rejects a static text operand on dataIntegrity", () => {
    expect(
      codesFor(
        mutate((m) => {
          const journey = m.journeys.find((j: { id: string }) => j.id === "place-order");
          journey.assertions.find((a: { kind: string }) => a.kind === "dataIntegrity").text = "Confirmed";
        }),
      ),
    ).toContain("MANIFEST_SCHEMA_INVALID");
  });
});

/** M4 — run operand domains. */
describe("M4: run label and output operands", () => {
  const cli = (args: readonly string[]) => runEntrypoint(REPO_ENTRYPOINT, { args, env: { ...VALID_ENV } });

  const runArgs = (manifestPath: string, label: string, out: string) => [
    "run",
    "--manifest",
    manifestPath,
    "--base-url",
    "https://app.example/",
    "--label",
    label,
    "--out",
    out,
    "--unit-ordinal",
    "1",
  ];

  it.each([
    ["empty label", "", "/tmp/out"],
    ["whitespace label", "   ", "/tmp/out"],
    ["newline label", `candidate${String.fromCharCode(10)}ERROR FORGED`, "/tmp/out"],
    ["empty out", "candidate", ""],
  ])("rejects %s before reaching RUN_NOT_IMPLEMENTED", async (_name, label, out) => {
    const result = await cli(runArgs(writeManifest(validManifest()), label, out));
    expect(result.code).toBe(3);
    expect(result.stderr).not.toContain("RUN_NOT_IMPLEMENTED");
    expect(result.stderr.split("\n").filter(Boolean)).toHaveLength(1);
  });

  it("accepts ordinary relative and absolute operator paths", async () => {
    // The operand is accepted, so the failure that follows is the unreachable target rather
    // than `OUT_INVALID`: S1 validated the string, S2 does the collecting.
    for (const out of ["units/unit-1", "/tmp/webrubric-units/unit-1", "./out"]) {
      const result = await cli(runArgs(writeManifest(shortTimeouts(validManifest())), "candidate", out));
      expect(result.stderr, out).toBe("ERROR READINESS_TIMEOUT\n");
    }
  });
});

/** L2 — no literal NUL byte may exist in any candidate source or text file. */
describe("L2: source byte hygiene", () => {
  it("finds no NUL byte in any tracked or task-owned file", async () => {
    const { execSync } = await import("node:child_process");
    const { readFileSync } = await import("node:fs");
    const listed = execSync("git ls-files && git ls-files --others --exclude-standard", {
      encoding: "utf8",
      cwd: new URL("../", import.meta.url).pathname,
    })
      .trim()
      .split("\n")
      .filter(Boolean);
    const offenders: string[] = [];
    for (const file of listed) {
      const bytes = readFileSync(new URL(`../${file}`, import.meta.url));
      if (bytes.includes(0)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});
