import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The positive control: a complete, realistic, valid manifest.
 *
 * It is a *realistic* manifest, not an exhaustive one — `test/contract-table.test.ts` is what
 * exercises every variant of every union. Mutation tables derive exactly one defect at a time
 * from a fresh copy, so each rejection test differs from a passing manifest in one respect only.
 */
export function validManifest(): Record<string, unknown> {
  return {
    manifestVersion: "1",
    appId: "acme-storefront",
    rubric: { id: "webrubric-core", version: "1.0.0" },
    dataClass: "disposable",
    target: {
      readinessPath: "/healthz",
      expectStatus: 200,
      timeoutMs: 30_000,
      pollMs: 500,
      preparedState: {
        expectedDigest: `sha256:${"a".repeat(64)}`,
        probe: {
          method: "GET",
          path: "/api/benchmark-state",
          // Unique and in canonical bytewise order.
          pointers: ["/catalogue/itemCount", "/orders/count"],
        },
      },
    },
    environment: {
      containerImage:
        "mcr.microsoft.com/playwright:v1.62.1-noble@sha256:dcc5531e97840b9b5e794f2814476b21571c5124a3fca2267d73041f56e7580e",
      locale: "en-GB",
      timezoneId: "Europe/Amsterdam",
      colorScheme: "light",
      reducedMotion: "reduce",
      forcedColors: "none",
      viewports: [
        { name: "desktop", width: 1280, height: 800, dprMilli: 1000 },
        { name: "mobile", width: 390, height: 844, dprMilli: 3000 },
      ],
      fixedClock: "2026-01-01T00:00:00.000Z",
    },
    auth: {
      mode: "form",
      stateEffect: "none",
      // Every auth input operand is a declared secret reference; a literal credential in a
      // manifest is a schema error, and auth declares no checkpoints, so it has no snapshot.
      secretRefs: [
        { envVar: "WEBRUBRIC_TEST_USERNAME", sensitivity: "low" },
        { envVar: "WEBRUBRIC_TEST_PASSWORD", sensitivity: "high" },
      ],
      steps: [
        { kind: "goto", path: "/sign-in" },
        {
          kind: "fill",
          locator: { strategy: "label", text: "Email" },
          value: { source: "secretRef", envVar: "WEBRUBRIC_TEST_USERNAME" },
        },
        {
          kind: "fill",
          locator: { strategy: "label", text: "Password" },
          value: { source: "secretRef", envVar: "WEBRUBRIC_TEST_PASSWORD" },
        },
        { kind: "click", locator: { strategy: "role", role: "button", name: "Sign in" } },
        { kind: "waitForUrl", path: "/dashboard" },
      ],
    },
    journeys: [
      {
        id: "gate-home-loads",
        tier: "gate",
        weightMilli: 1000,
        viewports: ["desktop"],
        stateEffect: "none",
        steps: [{ kind: "goto", path: "/" }, { kind: "snapshot", checkpointId: "home-loaded" }],
        assertions: [
          { kind: "elementVisible", locator: { strategy: "role", role: "heading", name: "Welcome" } },
        ],
        checkpoints: [{ id: "home-loaded" }],
      },
      {
        id: "browse-catalogue",
        tier: "scored",
        weightMilli: 600,
        viewports: ["desktop", "mobile"],
        stateEffect: "none",
        steps: [
          { kind: "goto", path: "/catalogue" },
          { kind: "click", locator: { strategy: "text", text: "Next page" } },
          { kind: "waitForSelector", locator: { strategy: "testId", testId: "product-grid" }, timeoutMs: 5000 },
          { kind: "snapshot", checkpointId: "catalogue-listed" },
        ],
        assertions: [
          { kind: "urlMatches", path: "/catalogue" },
          { kind: "httpStatusIn", path: "/catalogue", statuses: [200] },
          { kind: "noConsoleErrors" },
        ],
        checkpoints: [{ id: "catalogue-listed", description: "second page of the catalogue" }],
      },
      {
        id: "place-order",
        tier: "scored",
        weightMilli: 400,
        viewports: ["desktop"],
        stateEffect: "may-mutate",
        steps: [
          { kind: "goto", path: "/checkout" },
          { kind: "click", locator: { strategy: "role", role: "button", name: "Place order" } },
          { kind: "snapshot", checkpointId: "order-confirmed" },
          { kind: "reload" },
          // The final snapshot gives the mandatory final state a stable identity.
          { kind: "snapshot", checkpointId: "order-after-reload" },
        ],
        assertions: [
          { kind: "textPresent", text: "Order confirmed" },
          // Captures the status text at `order-confirmed` and compares it with the same
          // locator's text after the final step: the order must survive the reload.
          {
            kind: "dataIntegrity",
            checkpointId: "order-confirmed",
            locator: { strategy: "testId", testId: "order-status" },
          },
        ],
        checkpoints: [{ id: "order-confirmed" }, { id: "order-after-reload" }],
      },
      {
        id: "holdout-returns-flow",
        tier: "holdout",
        weightMilli: 500,
        viewports: ["desktop"],
        stateEffect: "none",
        steps: [
          { kind: "goto", path: "/returns" },
          { kind: "snapshot", checkpointId: "returns-visible" },
        ],
        assertions: [{ kind: "elementVisible", locator: { strategy: "testId", testId: "returns-form" } }],
        checkpoints: [{ id: "returns-visible" }],
      },
    ],
    budgets: [
      { viewport: "desktop", metric: "totalBytes", budget: 500_000, toleranceMilli: 500 },
      { viewport: "mobile", metric: "totalBytes", budget: 300_000, toleranceMilli: 500 },
    ],
    applicability: [
      { dimension: "D1", applicable: true },
      { dimension: "D2", applicable: true },
      { dimension: "D3", applicable: true },
      { dimension: "D4", applicable: true },
      { dimension: "D5", applicable: false, reason: "no document-structure requirements at v1" },
    ],
    runUnits: { required: 3 },
  };
}

/** Environment the positive control needs: both declared secrets, present and ≥ 8 characters. */
export const VALID_ENV: Readonly<Record<string, string>> = {
  WEBRUBRIC_TEST_USERNAME: "buyer@example.test",
  WEBRUBRIC_TEST_PASSWORD: "correct-horse-battery-staple",
};

export function writeManifest(value: unknown): string {
  const directory = mkdtempSync(join(tmpdir(), "webrubric-manifest-"));
  const path = join(directory, "manifest.json");
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  return path;
}

/** Applies one mutation to a fresh copy of the positive control. */
export function mutate(apply: (manifest: any) => void): Record<string, unknown> {
  const manifest = validManifest();
  apply(manifest);
  return manifest;
}

/** Shortens readiness/probe waits so fail-closed CLI cases finish quickly. */
export function shortTimeouts(manifest: Record<string, unknown>): Record<string, unknown> {
  const target = (manifest as { target: { timeoutMs: number; pollMs: number } }).target;
  target.timeoutMs = 300;
  target.pollMs = 50;
  return manifest;
}
