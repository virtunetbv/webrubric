import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { REPO_ENTRYPOINT, REPO_ROOT, runEntrypoint } from "./support/entrypoint.js";
import { VALID_ENV, mutate, shortTimeouts, validManifest, writeManifest } from "./support/manifest.js";

/**
 * Public CLI behavior for `validate` and `run` preflight — plan §7.3, §18 S1. These run the
 * installed entrypoint as a subprocess, so they observe exactly what an operator sees.
 */

const BASE_URL = "https://app.example/";

const cli = (args: readonly string[]) =>
  runEntrypoint(REPO_ENTRYPOINT, { args, env: { ...VALID_ENV } });

describe("validate and run at the installed entrypoint", () => {
  beforeAll(() => {
    if (!existsSync(join(REPO_ROOT, "dist", "cli.js"))) {
      throw new Error("dist/cli.js is missing — run `npm run build` before the tests");
    }
  });

  it("validates a good manifest, exits 0, and prints the selected schedule", async () => {
    const path = writeManifest(validManifest());
    const result = await cli(["validate", "--manifest", path]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("holdoutMode excluded");
    expect(result.stdout).toContain("4 scored place-order desktop may-mutate");
    expect(result.stdout).toMatch(/manifestHash [0-9a-f]{64}/);
    expect(result.stdout.trimEnd().endsWith("VALID")).toBe(true);
  });

  it("exposes holdout samples only under --include-holdout", async () => {
    const path = writeManifest(validManifest());
    const included = await cli(["validate", "--manifest", path, "--include-holdout"]);
    const excluded = await cli(["validate", "--manifest", path]);
    expect(included.code).toBe(0);
    expect(included.stdout).toContain("holdoutMode included");
    expect(included.stdout).toContain("holdout-returns-flow");
    expect(excluded.stdout).toContain("holdoutMode excluded");
    expect(excluded.stdout).not.toContain("holdout-returns-flow");
  });

  it("exits 3 with a fixed code on an unreadable manifest", async () => {
    const result = await cli(["validate", "--manifest", "/nonexistent/manifest.json"]);
    expect(result.code).toBe(3);
    expect(result.stderr).toBe("ERROR MANIFEST_UNREADABLE\n");
    // The path the operator typed is not echoed back (§14.1).
    expect(result.stderr).not.toContain("nonexistent");
  });

  /**
   * s5-1: one shared selector and validator. `run` must reject the identical manifest with the
   * identical message, before any browser path, whether or not `validate` ran first.
   */
  it("emits the identical fixed error from validate and from run on a holdout mutator", async () => {
    const path = writeManifest(
      mutate((m) => {
        m.journeys[3].stateEffect = "may-mutate";
      }),
    );
    const validated = await cli(["validate", "--manifest", path, "--include-holdout"]);
    const ran = await cli([
      "run",
      "--manifest",
      path,
      "--base-url",
      BASE_URL,
      "--label",
      "candidate",
      "--out",
      "/tmp/webrubric-unused",
      "--unit-ordinal",
      "1",
      "--include-holdout",
    ]);
    expect(validated.code).toBe(3);
    expect(ran.code).toBe(3);
    expect(ran.stderr).toBe(validated.stderr);
    expect(validated.stderr).toContain("ERROR SCHEDULE_MULTIPLE_MUTATORS");
    expect(validated.stderr).toContain("journey=place-order");
    expect(validated.stderr).toContain("journey=holdout-returns-flow");
    // The same manifest is accepted without the flag, because the holdout sample is then
    // absent from the selected schedule entirely.
    expect((await cli(["validate", "--manifest", path])).code).toBe(0);
  });

  it("rejects an invalid --base-url before reading the manifest", async () => {
    const path = writeManifest(validManifest());
    for (const baseUrl of ["https://user:pw@app.example/", "https://app.example/app", "file:///tmp/x"]) {
      const result = await cli([
        "run",
        "--manifest",
        path,
        "--base-url",
        baseUrl,
        "--label",
        "candidate",
        "--out",
        "/tmp/webrubric-unused",
        "--unit-ordinal",
        "1",
      ]);
      expect(result.code, baseUrl).toBe(3);
      expect(result.stderr).toBe("ERROR BASE_URL_INVALID\n");
    }
  });

  it("rejects a --unit-ordinal outside 1..runUnits.required", async () => {
    const path = writeManifest(validManifest());
    const attempt = (ordinal: string) =>
      cli([
        "run",
        "--manifest",
        path,
        "--base-url",
        BASE_URL,
        "--label",
        "candidate",
        "--out",
        "/tmp/webrubric-unused",
        "--unit-ordinal",
        ordinal,
      ]);
    for (const ordinal of ["0", "4", "x"]) {
      const result = await attempt(ordinal);
      expect(result.code, ordinal).toBe(3);
      expect(result.stderr).toBe("ERROR UNIT_ORDINAL_OUT_OF_RANGE\n");
    }
  });

  it("reaches collection on a valid manifest and fails closed when the target is unreachable", async () => {
    // S2 replaced the S1 `RUN_NOT_IMPLEMENTED` stub: preflight passes, collection starts, and
    // an unreachable target is a measurement failure — exit 4, nothing finalized (§7.4).
    const path = writeManifest(shortTimeouts(validManifest()));
    const result = await cli([
      "run",
      "--manifest",
      path,
      "--base-url",
      BASE_URL,
      "--label",
      "candidate",
      "--out",
      "/tmp/webrubric-unused",
      "--unit-ordinal",
      "2",
    ]);
    expect(result.code).toBe(4);
    expect(result.stderr).toBe("ERROR READINESS_TIMEOUT\n");
    expect(result.stdout).toBe("");
  });

  it("forwards no manifest content, host, or path in any rejection", async () => {
    const path = writeManifest(
      mutate((m) => {
        m.target.readinessPath = "/customers/alice@example.com/orders";
      }),
    );
    const result = await cli(["validate", "--manifest", path]);
    expect(result.code).toBe(3);
    expect(result.stderr).toBe("ERROR MANIFEST_PATH_INVALID\n");
    for (const secret of ["alice@example.com", "acme-storefront", "correct-horse-battery-staple", path]) {
      expect(result.stdout + result.stderr).not.toContain(secret);
    }
  });

  it("prints usage and exits 3 when required options are missing", async () => {
    for (const args of [["validate"], ["run", "--manifest", "/x"], ["validate", "--bogus"]]) {
      const result = await cli(args);
      expect(result.code, args.join(" ")).toBe(3);
      expect(result.stderr).toContain("usage:");
    }
  });
});

/**
 * S1 opens no browser. The preflight path must not even import one, so a rejected manifest can
 * never reach a browser launch. Asserted statically over the built module graph reachable from
 * the entrypoint's dynamic import target.
 */
describe("the browser boundary", () => {
  it("imports playwright only in the driver, and reaches the driver only dynamically", () => {
    const distDir = join(REPO_ROOT, "dist");
    const files: string[] = [];
    const walk = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const full = join(directory, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".js")) files.push(full);
      }
    };
    walk(distDir);
    expect(files.length).toBeGreaterThan(0);

    // `require.resolve("playwright")` in doctor reads the installed version without loading
    // the package; an import or require of it would actually load browser code.
    const importers = files.filter((file) => {
      const source = readFileSync(file, "utf8");
      return (
        /(?:^|[^.\w])import\s+[^;]*from\s*["']playwright["']/.test(source) ||
        /(?:^|[^.\w])import\s*\(\s*["']playwright["']\s*\)/.test(source) ||
        /(?<!\.resolve\()\brequire\s*\(\s*["']playwright["']\s*\)/.test(source)
      );
    });
    // Exactly one module may touch a browser: the driver.
    expect(importers.map((file) => file.replace(`${distDir}/`, ""))).toEqual(["run/driver.js"]);

    // And nothing static reaches it: `doctor`, `validate`, and `probe` must not load a browser
    // module at all, and `run` must not load one until preflight has passed.
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      expect(/import\s+[^;]*from\s*["'][^"']*driver\.js["']/.test(source), file).toBe(false);
    }
    const executor = readFileSync(join(distDir, "run", "execute.js"), "utf8");
    expect(executor).toMatch(/await import\(\s*["']\.\/driver\.js["']\s*\)/);
  });
});
