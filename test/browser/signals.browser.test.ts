import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REPO_ENTRYPOINT, runEntrypoint } from "../support/entrypoint.js";
import {
  BROWSER_ENV,
  BROWSER_TESTS_ENABLED,
  createLifecycle,
  fixtureManifest,
  unitDir,
  writeBenchmarkRoot,
} from "./support.js";

/**
 * §14.1 subprocess signal cases 11–13, against a run that is actually in flight.
 *
 *   11. a signal **before** the atomic commit — only `CANCELLED`, exit 4, nothing finalized;
 *   12. a **second** signal during teardown — immediate exit 4, no further output;
 *   13. a signal **after** the commit — exit 4, and the committed unit stays complete.
 *
 * These are synchronized through the lifecycle seam rather than by sleeping: the run announces
 * the phase it has entered, and holds at a named gate the test never releases. A signal that
 * lands while the process is parked at a gate is *provably* inside that window, and the process
 * exiting 4 without ever passing the gate is what proves the handler acted.
 */

const describeBrowser = BROWSER_TESTS_ENABLED ? describe : describe.skip;

let site: { origin: string; resetState: () => void; close: () => Promise<void> };
let expectedDigest: string;

beforeAll(async () => {
  if (!BROWSER_TESTS_ENABLED) return;
  const { startStaticSite } = await import("../../fixtures/apps/static-site/server.mjs");
  site = await startStaticSite();
  const { manifestPath } = writeBenchmarkRoot(fixtureManifest(`sha256:${"0".repeat(64)}`));
  const probed = await runEntrypoint(REPO_ENTRYPOINT, {
    args: ["probe", "--manifest", manifestPath, "--base-url", `${site.origin}/`],
    env: { ...BROWSER_ENV },
  });
  expect(probed.code).toBe(0);
  expectedDigest = probed.stdout.trim();
});

afterAll(async () => {
  await site?.close();
});

interface RunHandle {
  readonly signal: (name: NodeJS.Signals) => void;
  readonly settled: Promise<{ code: number | null; stdout: string; stderr: string }>;
}

function startRun(args: readonly string[], env: Record<string, string>): RunHandle {
  const child = spawn(process.execPath, [REPO_ENTRYPOINT, ...args], {
    env: { PATH: process.env["PATH"] ?? "", ...BROWSER_ENV, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => (stdout += chunk));
  child.stderr.on("data", (chunk: string) => (stderr += chunk));
  return {
    signal: (name) => child.kill(name),
    settled: new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    }),
  };
}

describeBrowser("cancellation around the atomic commit", () => {
  const argsFor = (out: string, manifestPath: string) => [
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
    "1",
  ];

  it("case 11 — a signal before the commit prints only CANCELLED, exits 4, finalizes nothing", async () => {
    site.resetState();
    const { manifestPath } = writeBenchmarkRoot(fixtureManifest(expectedDigest));
    const out = unitDir();
    const lifecycle = createLifecycle();

    // Only the marker: no gate, so teardown runs straight through.
    const run = startRun(argsFor(out, manifestPath), {
      WEBRUBRIC_TEST_LIFECYCLE: lifecycle.markerPath,
    });
    // Collection has demonstrably started and no commit can have happened.
    await lifecycle.waitForPhase("COLLECTING");
    run.signal("SIGINT");

    const result = await run.settled;
    expect(result.code).toBe(4);
    expect(result.stderr).toBe("CANCELLED\n");
    expect(result.stdout).toBe("");
    expect(existsSync(out)).toBe(false);
    expect(lifecycle.phases()).not.toContain("COMMITTED");
  });

  it("case 12 — a second signal delivered during teardown exits 4 at once, with no further output", async () => {
    site.resetState();
    const { manifestPath } = writeBenchmarkRoot(fixtureManifest(expectedDigest));
    const out = unitDir();
    const lifecycle = createLifecycle();

    // The teardown gate parks the run inside its teardown window. The test never releases it,
    // so the process can only leave that window by acting on the second signal.
    const run = startRun(argsFor(out, manifestPath), {
      WEBRUBRIC_TEST_LIFECYCLE: lifecycle.markerPath,
      WEBRUBRIC_TEST_TEARDOWN_GATE: lifecycle.teardownGate,
    });
    await lifecycle.waitForPhase("COLLECTING");
    run.signal("SIGINT");
    // Teardown has begun and is now parked: the second signal is provably inside the window.
    await lifecycle.waitForPhase("TEARDOWN");
    run.signal("SIGTERM");

    const result = await run.settled;
    expect(result.code).toBe(4);
    // The guarded path exits immediately: the first signal never got to print, and the second
    // prints nothing at all.
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("");
    expect(existsSync(out)).toBe(false);
    // The gate was never released, which is what makes the delivery window certain.
    expect(existsSync(lifecycle.teardownGate)).toBe(false);
  });

  it("case 13 — a signal after that run's own commit exits 4 and leaves its unit complete", async () => {
    site.resetState();
    const { manifestPath } = writeBenchmarkRoot(fixtureManifest(expectedDigest));
    const out = unitDir();
    const lifecycle = createLifecycle();

    // The post-commit gate parks the *same* process immediately after its atomic commit.
    const run = startRun(argsFor(out, manifestPath), {
      WEBRUBRIC_TEST_LIFECYCLE: lifecycle.markerPath,
      WEBRUBRIC_TEST_POSTCOMMIT_GATE: lifecycle.postCommitGate,
    });
    await lifecycle.waitForPhase("COMMITTED");

    // The unit is already on disk, complete, before the signal is sent.
    const artifacts = readdirSync(out).sort();
    expect(artifacts).toEqual(["index.json", "index.sha256", "score-input.json", "unit.json"]);
    const before = artifacts.map((name) => readFileSync(join(out, name), "utf8"));

    run.signal("SIGINT");

    const result = await run.settled;
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("CANCELLED");
    // A late signal must never relabel, truncate, or delete a committed unit.
    expect(readdirSync(out).sort()).toEqual(artifacts);
    expect(artifacts.map((name) => readFileSync(join(out, name), "utf8"))).toEqual(before);
    expect(existsSync(lifecycle.postCommitGate)).toBe(false);
  });
});
