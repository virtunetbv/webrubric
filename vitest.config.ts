import { defineConfig } from "vitest/config";

/**
 * Browser tests are opt-in.
 *
 * `test/browser/*.browser.test.ts` launch a real sandboxed Chromium and are meant to run **only**
 * in the disposable hardened image, under the shipped seccomp profile, as a non-root user,
 * against test-local fixture servers. An ordinary `npm test` on a host where browsers are
 * intentionally absent must not attempt a launch, so they are excluded unless
 * `WEBRUBRIC_BROWSER_TESTS=1` is set.
 *
 * The files themselves are also self-gating (`describe.skip` without the switch), so neither
 * mechanism alone can start a browser by accident.
 */
const browserTestsEnabled = process.env["WEBRUBRIC_BROWSER_TESTS"] === "1";

export default defineConfig({
  test: {
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      ...(browserTestsEnabled ? [] : ["**/*.browser.test.ts"]),
    ],
    // A real browser journey is slower than a unit test; the host suite is unaffected.
    testTimeout: browserTestsEnabled ? 120_000 : 15_000,
    hookTimeout: browserTestsEnabled ? 120_000 : 15_000,
  },
});
