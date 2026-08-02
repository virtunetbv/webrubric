import { describe, expect, it } from "vitest";
import { bounded, LIFECYCLE_TIMEOUT_MS } from "../src/run/bounded.js";
import { RunError } from "../src/run/errors.js";

/**
 * Finding 4. Browser lifecycle calls — opening a context or page, installing the fixed clock,
 * closing either one — are calls into an untrusted external process. Before this, they were
 * neither bounded nor translated: a hang was permanent, and a rejection escaped `src/run/` to be
 * reported by the entrypoint as `INTERNAL_ERROR` at exit 6, blaming WebRubric for an
 * environmental failure that §7.4 assigns to exit 4.
 *
 * These cases pin the guarantee itself. Wiring it into the real Playwright calls is exercised by
 * the hardened browser suite, which cannot run here.
 */
describe("bounded browser lifecycle operations", () => {
  it("returns the value unchanged when the operation settles", async () => {
    await expect(bounded(async () => "opened", "BROWSER_CRASHED")).resolves.toBe("opened");
  });

  it("translates a rejection into the requested fixed code", async () => {
    let error: RunError | undefined;
    try {
      await bounded(() => Promise.reject(new Error("boom")), "BROWSER_CRASHED");
    } catch (thrown) {
      error = thrown as RunError;
    }
    expect(error).toBeInstanceOf(RunError);
    expect(error?.code).toBe("BROWSER_CRASHED");
  });

  it("forwards no message, stack, or cause from the underlying failure", async () => {
    const secretish = "chrome-error://chromewebdata/ at /home/operator/app";
    let error: RunError | undefined;
    try {
      await bounded(() => Promise.reject(new Error(secretish)), "BROWSER_CRASHED");
    } catch (thrown) {
      error = thrown as RunError;
    }
    const rendered = `${error?.message} ${error?.stack ?? ""} ${String(error?.cause)}`;
    expect(rendered).not.toContain("chrome-error");
    expect(rendered).not.toContain("/home/operator/app");
    expect(error?.cause).toBeUndefined();
  });

  it("carries the manifest-owned context so the finding names the sample", async () => {
    let error: RunError | undefined;
    try {
      await bounded(() => Promise.reject(new Error("boom")), "BROWSER_CRASHED", {
        journeyId: "browse",
        viewportName: "desktop",
      });
    } catch (thrown) {
      error = thrown as RunError;
    }
    expect(error?.context).toEqual({ journeyId: "browse", viewportName: "desktop" });
  });

  it("gives up on an operation that never settles", async () => {
    let error: RunError | undefined;
    try {
      // Never settles — the shape of a renderer that has stopped responding.
      await bounded(() => new Promise<never>(() => undefined), "BROWSER_CRASHED", {}, 20);
    } catch (thrown) {
      error = thrown as RunError;
    }
    expect(error).toBeInstanceOf(RunError);
    expect(error?.code).toBe("BROWSER_CRASHED");
  });

  it("does not hold the process open after the operation settles", async () => {
    // A pending timer with a live handle would keep an otherwise finished run alive.
    const before = process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
    await bounded(async () => "opened", "BROWSER_CRASHED", {}, LIFECYCLE_TIMEOUT_MS);
    const after = process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
    expect(after).toBe(before);
  });
});
