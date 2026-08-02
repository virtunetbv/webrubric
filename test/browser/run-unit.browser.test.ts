import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { validateArtifactIndex } from "../../src/evidence/artifact-index.js";
import { runSchemas } from "../../src/evidence/run-schema.js";
import { REPO_ENTRYPOINT, runEntrypoint } from "../support/entrypoint.js";
import {
  BROWSER_ENV,
  BROWSER_TESTS_ENABLED,
  INJECTED,
  STORAGE_STATE_ENV_VAR,
  crossOriginJourneyManifest,
  fixtureManifest,
  mutatingAuthManifest,
  mutatingJourneyManifest,
  storageStateManifest,
  storageStateValue,
  unitDir,
  writeBenchmarkRoot,
} from "./support.js";

/**
 * S2 end-to-end acceptance — plan §7.1, §11.2, §12.1, §12.4, §14, §14.1, §19.
 *
 * Every case here launches a real sandboxed Chromium against the disposable static-site fixture.
 * Run only in the hardened image: `WEBRUBRIC_BROWSER_TESTS=1 npm run test:browser`.
 */

const describeBrowser = BROWSER_TESTS_ENABLED ? describe : describe.skip;

let site: {
  origin: string;
  mutateProjectedState: () => void;
  sessionCookie: () => { name: string; value: string };
  observations: () => { formSignIns: number; authenticatedLoads: number };
  setExternalOrigin: (origin: string) => void;
  resetState: () => void;
  close: () => Promise<void>;
};
let expectedDigest: string;

const cli = (args: readonly string[], env: Record<string, string> = {}) =>
  runEntrypoint(REPO_ENTRYPOINT, { args, env: { ...BROWSER_ENV, ...env } });

const runArgs = (manifestPath: string, out: string, extra: readonly string[] = []) => [
  "run",
  "--manifest",
  manifestPath,
  "--base-url",
  `${site.origin}/`,
  "--label",
  "candidate",
  "--out",
  out,
  "--unit-ordinal",
  "2",
  ...extra,
];

beforeAll(async () => {
  if (!BROWSER_TESTS_ENABLED) return;
  const { startStaticSite } = await import("../../fixtures/apps/static-site/server.mjs");
  site = await startStaticSite();
  // Establish the expected digest from the fixture's own initial state via the public command.
  const { manifestPath } = writeBenchmarkRoot(fixtureManifest(`sha256:${"0".repeat(64)}`));
  const probed = await cli(["probe", "--manifest", manifestPath, "--base-url", `${site.origin}/`]);
  expect(probed.code).toBe(0);
  expectedDigest = probed.stdout.trim();
});

afterAll(async () => {
  await site?.close();
});

describeBrowser("a successful run unit", () => {
  it("exits 0, reports finalization only, and writes exactly the four artifacts", async () => {
    site.resetState();
    const { manifestPath } = writeBenchmarkRoot(fixtureManifest(expectedDigest));
    const out = unitDir();

    const result = await cli(runArgs(manifestPath, out));

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("FINALIZED unit-ordinal=2\n");
    // No dimension, aggregate, gate verdict, stability, regression, or improvement (§6.1).
    for (const forbidden of ["dimension", "aggregate", "score", "stab", "regress", "improve", "VALID", "INVALID"]) {
      expect(result.stdout.toLowerCase(), forbidden).not.toContain(forbidden.toLowerCase());
    }
    expect(readdirSync(out).sort()).toEqual(["index.json", "index.sha256", "score-input.json", "unit.json"]);
  });

  it("produces a schema-conformant, self-validating unit", async () => {
    site.resetState();
    const { manifestPath } = writeBenchmarkRoot(fixtureManifest(expectedDigest));
    const out = unitDir();
    expect((await cli(runArgs(manifestPath, out))).code).toBe(0);

    const unit = JSON.parse(readFileSync(join(out, "unit.json"), "utf8"));
    const scoreInput = JSON.parse(readFileSync(join(out, "score-input.json"), "utf8"));
    const index = JSON.parse(readFileSync(join(out, "index.json"), "utf8"));
    expect(runSchemas.unit.safeParse(unit).success).toBe(true);
    expect(runSchemas.scoreInput.safeParse(scoreInput).success).toBe(true);
    expect(runSchemas.index.safeParse(index).success).toBe(true);
    expect(validateArtifactIndex(out, index)).toEqual([]);
    expect(scoreInput.preparedState.observedDigest).toBe(expectedDigest);
    expect(scoreInput.environmentFingerprint.browserName).toBe("chromium");
  });

  it("lets score-input alone recover the contract with the manifest deleted", async () => {
    site.resetState();
    const { root, manifestPath } = writeBenchmarkRoot(fixtureManifest(expectedDigest));
    const out = unitDir();
    expect((await cli(runArgs(manifestPath, out))).code).toBe(0);

    rmSync(root, { recursive: true, force: true });
    expect(existsSync(manifestPath)).toBe(false);

    const scoreInput = JSON.parse(readFileSync(join(out, "score-input.json"), "utf8"));
    expect(scoreInput.budgets).toHaveLength(2);
    expect(scoreInput.journeys.find((j: { id: string }) => j.id === "browse-catalogue").weightMilli).toBe(600);
    expect(scoreInput.applicability.some((a: { applicable: boolean }) => a.applicable)).toBe(true);
    expect(scoreInput.viewports.map((v: { name: string }) => v.name)).toEqual(["desktop", "mobile"]);
    expect(scoreInput.selectedSchedule).toHaveLength(4);
    expect(scoreInput.unitOrdinal).toBe(2);
    expect(scoreInput.runUnits.required).toBe(3);
    expect(scoreInput.manifestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(scoreInput.fixtureHash).toMatch(/^[0-9a-f]{64}$/);
    expect(scoreInput.environmentFingerprint.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("persists holdout samples only under --include-holdout, with the null sentinel otherwise", async () => {
    site.resetState();
    const excludedOut = unitDir();
    const { manifestPath } = writeBenchmarkRoot(fixtureManifest(expectedDigest));
    expect((await cli(runArgs(manifestPath, excludedOut))).code).toBe(0);
    const excluded = JSON.parse(readFileSync(join(excludedOut, "score-input.json"), "utf8"));
    expect(excluded.holdoutMode).toBe("excluded");
    expect(excluded.holdoutHash).toBeNull();
    expect(excluded.selectedSchedule.some((s: { tier: string }) => s.tier === "holdout")).toBe(false);

    site.resetState();
    const includedOut = unitDir();
    const included = await cli(runArgs(manifestPath, includedOut, ["--include-holdout"]));
    expect(included.code).toBe(0);
    const withHoldout = JSON.parse(readFileSync(join(includedOut, "score-input.json"), "utf8"));
    expect(withHoldout.holdoutMode).toBe("included");
    expect(withHoldout.selectedSchedule.some((s: { tier: string }) => s.tier === "holdout")).toBe(true);
    // §11.1: a real hash over the holdout subtree, never conflated with the `null` sentinel,
    // and `fixtureHash` still excludes that subtree, so the two differ.
    expect(withHoldout.holdoutHash).toMatch(/^[0-9a-f]{64}$/);
    expect(withHoldout.holdoutHash).not.toBe(withHoldout.fixtureHash);
    expect(withHoldout.fixtureHash).toBe(excluded.fixtureHash);
  });
});

describeBrowser("§14.1 suppression in finalized evidence and tool output", () => {
  it("persists no secret, app string, host, path, or operand anywhere", async () => {
    site.resetState();
    const { manifestPath } = writeBenchmarkRoot(fixtureManifest(expectedDigest));
    const out = unitDir();
    const result = await cli(runArgs(manifestPath, out));
    expect(result.code).toBe(0);

    const bytes = readdirSync(out)
      .map((name) => readFileSync(join(out, name)))
      .reduce((all, buffer) => Buffer.concat([all, buffer]), Buffer.alloc(0))
      .toString("utf8");
    const emitted = result.stdout + result.stderr;

    for (const forbidden of [
      INJECTED.secret,
      INJECTED.username,
      INJECTED.appString,
      INJECTED.sourcePath,
      site.origin,
      "127.0.0.1",
      "http://",
      "/api/benchmark-state",
      "/checkout",
    ]) {
      expect(bytes, `evidence must not contain ${forbidden}`).not.toContain(forbidden);
      expect(emitted, `output must not contain ${forbidden}`).not.toContain(forbidden);
    }
  });
});

describeBrowser("state and containment failures finalize nothing", () => {
  it("refuses a destination that already exists, at the collection boundary", async () => {
    site.resetState();
    const { manifestPath } = writeBenchmarkRoot(fixtureManifest(expectedDigest));
    const out = unitDir();
    expect((await cli(runArgs(manifestPath, out))).code).toBe(0);
    const before = readdirSync(out).sort();

    const beforeBytes = before.map((name) => readFileSync(join(out, name), "utf8"));

    site.resetState();
    const second = await cli(runArgs(manifestPath, out));
    // A write failure is a measurement failure — exit 4 with a fixed code, never exit 6 — and
    // the already-finalized bytes are untouched.
    expect(second.code).toBe(4);
    expect(second.stderr).toBe("ERROR UNIT_WRITE_FAILED\n");
    expect(readdirSync(out).sort()).toEqual(before);
    expect(before.map((name) => readFileSync(join(out, name), "utf8"))).toEqual(beforeBytes);
  });

  it("exits 4 when the prepared state does not match before the unit begins", async () => {
    site.resetState();
    const { manifestPath } = writeBenchmarkRoot(fixtureManifest(`sha256:${"1".repeat(64)}`));
    const out = unitDir();
    const result = await cli(runArgs(manifestPath, out));
    expect(result.code).toBe(4);
    expect(result.stderr).toBe("ERROR PREPARED_STATE_MISMATCH\n");
    expect(existsSync(out)).toBe(false);
  });
});

describeBrowser("--capture-diagnostics", () => {
  it("marks the unit diagnostic and still persists no app string", async () => {
    site.resetState();
    const { manifestPath } = writeBenchmarkRoot(fixtureManifest(expectedDigest));
    const out = unitDir();
    expect((await cli(runArgs(manifestPath, out, ["--capture-diagnostics"]))).code).toBe(0);

    const scoreInput = JSON.parse(readFileSync(join(out, "score-input.json"), "utf8"));
    const unit = JSON.parse(readFileSync(join(out, "unit.json"), "utf8"));
    expect(scoreInput.diagnostic).toBe(true);
    expect(unit.diagnostic).toBe(true);

    const bytes = readdirSync(out)
      .map((name) => readFileSync(join(out, name), "utf8"))
      .join("");
    for (const forbidden of [INJECTED.secret, INJECTED.username, site.origin]) {
      expect(bytes, forbidden).not.toContain(forbidden);
    }
  });

  it("leaves the default path free of the diagnostic marker", async () => {
    site.resetState();
    const { manifestPath } = writeBenchmarkRoot(fixtureManifest(expectedDigest));
    const out = unitDir();
    expect((await cli(runArgs(manifestPath, out))).code).toBe(0);
    expect(JSON.parse(readFileSync(join(out, "score-input.json"), "utf8")).diagnostic).toBe(false);
  });
});

/**
 * Finding 7. Authentication and containment evidence that only a real browser can produce.
 *
 * Every case here is deterministic: it reads a counter the application itself kept, or drives a
 * navigation whose outcome is fixed by the fixture's routing. None waits on a timer racing the
 * run — a sleep would make a pass mean "the mutation happened to land in the window", which is
 * not evidence of anything.
 */
describeBrowser("authentication is performed inside every sample's own context", () => {
  it("repeats form auth once per sample, never once for a context that is discarded", async () => {
    site.resetState();
    const { manifestPath } = writeBenchmarkRoot(fixtureManifest(expectedDigest));
    const out = unitDir();

    const result = await cli(runArgs(manifestPath, out));
    expect(result.code).toBe(0);

    // The selected schedule is the ground truth for how many fresh contexts were opened.
    const scoreInput = JSON.parse(readFileSync(join(out, "score-input.json"), "utf8"));
    const samples = scoreInput.selectedSchedule.length;
    expect(samples).toBeGreaterThan(1);

    // One sign-in POST per sample. Authenticating once and reusing the session would leave this
    // at 1 — which is exactly the defect §7.1 forbids.
    expect(site.observations().formSignIns).toBe(samples);
  });

  it("applies declared storage state to every fresh context", async () => {
    site.resetState();
    const { manifestPath } = writeBenchmarkRoot(storageStateManifest(expectedDigest));
    const out = unitDir();

    const result = await cli(runArgs(manifestPath, out), {
      [STORAGE_STATE_ENV_VAR]: storageStateValue(site.sessionCookie(), site.origin),
    });

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");

    const scoreInput = JSON.parse(readFileSync(join(out, "score-input.json"), "utf8"));
    expect(scoreInput.auth.mode).toBe("storageState");
    const samples = scoreInput.selectedSchedule.length;
    expect(samples).toBe(2);

    // Every context presented the session cookie. A context that missed the state would have
    // rendered the signed-out page and failed its assertion instead.
    expect(site.observations().authenticatedLoads).toBe(samples);
    // Storage state is authentication, not a sign-in: no form was submitted.
    expect(site.observations().formSignIns).toBe(0);
  });

  it("fails closed when the declared storage state is absent", async () => {
    site.resetState();
    const { manifestPath } = writeBenchmarkRoot(storageStateManifest(expectedDigest));
    const out = unitDir();

    // Preflight refuses an undeclared-but-required secret before collection begins (§7.4 exit 3),
    // so the unauthenticated run never happens at all.
    const result = await cli(runArgs(manifestPath, out));
    expect(result.code).toBe(3);
    expect(existsSync(out)).toBe(false);
    expect(site.observations().authenticatedLoads).toBe(0);
  });

  it("exits 4 without finalizing when the declared storage state is malformed", async () => {
    site.resetState();
    const { manifestPath } = writeBenchmarkRoot(storageStateManifest(expectedDigest));
    const out = unitDir();

    const result = await cli(runArgs(manifestPath, out), {
      // Long enough to satisfy the secret-length rule, and not a storage state.
      [STORAGE_STATE_ENV_VAR]: "not-a-storage-state-document",
    });

    expect(result.code).toBe(4);
    expect(result.stderr).toBe("ERROR AUTH_FAILED\n");
    expect(existsSync(out)).toBe(false);
    // Fail-closed means the browser never opened an unauthenticated context against the app.
    expect(site.observations().authenticatedLoads).toBe(0);
  });

  it("aborts when authentication itself moves projected state", async () => {
    site.resetState();
    const { manifestPath } = writeBenchmarkRoot(mutatingAuthManifest(expectedDigest));
    const out = unitDir();

    const result = await cli(runArgs(manifestPath, out));

    // Auth is fixed at `stateEffect: "none"`, so the post-auth probe must catch this before any
    // journey runs on disturbed state.
    expect(result.code).toBe(4);
    // The before-sample probe necessarily passed: state was clean until auth itself ran. So a
    // mismatch naming this sample can only be the post-auth check.
    expect(result.stderr).toBe(
      "ERROR PREPARED_STATE_MISMATCH journey=gate-home viewport=desktop\n",
    );
    expect(existsSync(out)).toBe(false);

    // The regression guard. Authentication must have *completed* — the application counted the
    // sign-in — rather than stranding on a missing control and failing as `AUTH_FAILED`, which is
    // a different finding and would not exercise the probe at all.
    expect(site.observations().formSignIns).toBe(1);
  });
});

describeBrowser("containment failures a page navigation can cause", () => {
  it("detects a journey-caused mutation after its own non-mutating sample", async () => {
    site.resetState();
    const { manifestPath } = writeBenchmarkRoot(mutatingJourneyManifest(expectedDigest));
    const out = unitDir();

    const result = await cli(runArgs(manifestPath, out));

    expect(result.code).toBe(4);
    // The naming is the evidence: this is the *post-sample* check for the journey that lied
    // about its state effect, not a stray before-sample check or a racing timer.
    expect(result.stderr).toBe(
      "ERROR PREPARED_STATE_MISMATCH journey=undeclared-mutation viewport=desktop\n",
    );
    expect(existsSync(out)).toBe(false);
  });

  it("exits 4 when a page navigation is redirected to another origin", async () => {
    site.resetState();
    const { startStaticSite } = await import("../../fixtures/apps/static-site/server.mjs");
    const elsewhere = await startStaticSite();
    site.setExternalOrigin(elsewhere.origin);
    try {
      expect(new URL(elsewhere.origin).port).not.toBe(new URL(site.origin).port);

      const { manifestPath } = writeBenchmarkRoot(crossOriginJourneyManifest(expectedDigest));
      const out = unitDir();

      const result = await cli(runArgs(manifestPath, out));

      expect(result.code).toBe(4);
      expect(result.stderr).toContain("ERROR CROSS_ORIGIN_REDIRECT");
      // No host, port, or URL of either origin is forwarded (§14.1).
      expect(result.stderr).not.toContain("127.0.0.1");
      expect(result.stderr).not.toContain(new URL(elsewhere.origin).port);
      expect(existsSync(out)).toBe(false);
    } finally {
      site.setExternalOrigin("");
      await elsewhere.close();
    }
  });
});
