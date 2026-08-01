import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { evaluateDoctor, type DoctorEnvironment } from "../src/doctor/evaluate.js";
import { REPO_ENTRYPOINT, REPO_ROOT, runEntrypoint } from "./support/entrypoint.js";

const SATISFIED: DoctorEnvironment = {
  packagePlaywrightVersion: "1.62.1",
  imagePlaywrightVersion: "1.62.1",
  uid: 10_000,
  seccompMode: 2,
  userNamespaceProbe: "allowed",
  afAlgProbe: "denied",
};

/**
 * Plan §18 S0: `doctor` exits 0 when the preconditions hold, and 3 when the package and image
 * Playwright versions differ, when running as root, or when the required seccomp policy is
 * absent. Every check fails closed.
 */
describe("doctor preconditions", () => {
  it("exits 0 when every precondition holds", () => {
    const report = evaluateDoctor(SATISFIED);
    expect(report.exitCode).toBe(0);
    expect(report.checks.filter((check) => !check.ok)).toEqual([]);
  });

  it("exits 3 when the package and image Playwright versions differ", () => {
    const report = evaluateDoctor({ ...SATISFIED, imagePlaywrightVersion: "1.62.0" });
    expect(report.exitCode).toBe(3);
    expect(report.checks.find((check) => check.id === "playwright-version")?.ok).toBe(false);
  });

  it("exits 3 when the image declares no Playwright version", () => {
    const report = evaluateDoctor({ ...SATISFIED, imagePlaywrightVersion: null });
    expect(report.exitCode).toBe(3);
    expect(report.checks.find((check) => check.id === "playwright-version")?.ok).toBe(false);
  });

  it("exits 3 when running as root", () => {
    const report = evaluateDoctor({ ...SATISFIED, uid: 0 });
    expect(report.exitCode).toBe(3);
    expect(report.checks.find((check) => check.id === "non-root-user")?.ok).toBe(false);
  });

  it("exits 3 when no seccomp filter is loaded", () => {
    const report = evaluateDoctor({ ...SATISFIED, seccompMode: 0 });
    expect(report.exitCode).toBe(3);
    expect(report.checks.find((check) => check.id === "seccomp-filter")?.ok).toBe(false);
  });

  /**
   * S0-H2. A loaded filter is not the required policy: Docker applies its own mode-2 default
   * when no profile is supplied, and that default denies the user-namespace operation
   * Chromium's sandbox depends on. The behavioral probe is what separates the two.
   */
  it("exits 3 when a filter is loaded but the namespace policy denies user namespaces", () => {
    const report = evaluateDoctor({ ...SATISFIED, seccompMode: 2, userNamespaceProbe: "denied" });
    expect(report.exitCode).toBe(3);
    expect(report.checks.find((check) => check.id === "namespace-policy")?.ok).toBe(false);
  });

  it("exits 3 when the namespace probe cannot run", () => {
    const report = evaluateDoctor({ ...SATISFIED, userNamespaceProbe: "unavailable" });
    expect(report.exitCode).toBe(3);
    expect(report.checks.find((check) => check.id === "namespace-policy")?.ok).toBe(false);
  });

  /**
   * S0-H2, second runtime correction. A permissive default profile can allow the user
   * namespace and still not be the required policy: Podman 4.9.3's default does exactly
   * that. The required profile denies the kernel crypto API, so the two observations
   * together — not either alone — are what identify the policy.
   */
  it("exits 3 when a filter is loaded but AF_ALG sockets are permitted", () => {
    const report = evaluateDoctor({ ...SATISFIED, userNamespaceProbe: "allowed", afAlgProbe: "allowed" });
    expect(report.exitCode).toBe(3);
    expect(report.checks.find((check) => check.id === "af-alg-policy")?.ok).toBe(false);
  });

  it("exits 3 when the AF_ALG probe cannot produce a controlled result", () => {
    const report = evaluateDoctor({ ...SATISFIED, afAlgProbe: "unavailable" });
    expect(report.exitCode).toBe(3);
    expect(report.checks.find((check) => check.id === "af-alg-policy")?.ok).toBe(false);
  });
});

describe("doctor at the installed entrypoint", () => {
  beforeAll(() => {
    if (!existsSync(join(REPO_ROOT, "dist", "cli.js"))) {
      throw new Error("dist/cli.js is missing — run `npm run build` before the tests");
    }
  });

  /**
   * S0-M1 regression, scoped to what it actually proves: the version marker is read from a
   * build-authored file, so no environment variable turns a host without that file into a pass.
   * It says nothing about a container operator, who can bind-mount over the path — CI covers
   * that boundary with a deliberate mismatch mount.
   */
  it("cannot be made to pass by environment variables on a non-image host", async () => {
    const result = await runEntrypoint(REPO_ENTRYPOINT, {
      args: ["doctor"],
      env: {
        WEBRUBRIC_IMAGE_PLAYWRIGHT_VERSION: "1.62.1",
        WEBRUBRIC_IMAGE_PLAYWRIGHT_VERSION_FILE: "/tmp/forged",
      },
    });
    expect(result.code).toBe(3);
    expect(result.stdout).toContain("FAIL playwright-version: image metadata absent");
  });
});
