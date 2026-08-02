import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Support for the opt-in browser suite.
 *
 * These tests launch a real Chromium with `chromiumSandbox: true` and must run **only** in the
 * disposable hardened image under the shipped seccomp profile, as a non-root user, against
 * test-local fixture servers. They are gated on `WEBRUBRIC_BROWSER_TESTS=1` so an ordinary
 * `npm test` on a host without browsers never attempts a launch.
 */

export const BROWSER_TESTS_ENABLED = process.env["WEBRUBRIC_BROWSER_TESTS"] === "1";

/** Injected strings the finalized evidence and the tool's output must never contain. */
export const INJECTED = {
  secret: "correct-horse-battery-staple",
  username: "buyer-alice@example.test",
  appString: "Order confirmed",
  sourcePath: "/srv/acme-payroll-internal/db.ts",
} as const;

const browserRuntimeEnv = Object.fromEntries(
  ["HOME", "PLAYWRIGHT_BROWSERS_PATH", "LANG", "LC_ALL"].flatMap((name) => {
    const value = process.env[name];
    return value === undefined ? [] : [[name, value]];
  }),
) as Readonly<Record<string, string>>;

export const BROWSER_ENV: Readonly<Record<string, string>> = {
  ...browserRuntimeEnv,
  WEBRUBRIC_TEST_USERNAME: INJECTED.username,
  WEBRUBRIC_TEST_PASSWORD: INJECTED.secret,
};

/**
 * A manifest matching `fixtures/apps/static-site`. Its prepared-state pointers project the two
 * counters the fixture exposes, and `place-order` is the single trailing `may-mutate` sample.
 */
export function fixtureManifest(expectedDigest: string): Record<string, unknown> {
  return {
    manifestVersion: "1",
    appId: "static-site",
    rubric: { id: "webrubric-core", version: "1.0.0" },
    dataClass: "disposable",
    target: {
      readinessPath: "/healthz",
      expectStatus: 200,
      timeoutMs: 15_000,
      pollMs: 100,
      preparedState: {
        expectedDigest,
        probe: { method: "GET", path: "/api/benchmark-state", pointers: ["/catalogue/itemCount", "/orders/count"] },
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
        { name: "mobile", width: 390, height: 844, dprMilli: 2000 },
      ],
      fixedClock: "2026-01-01T00:00:00.000Z",
    },
    auth: {
      mode: "form",
      stateEffect: "none",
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
        // The submit is what makes auth *observable*: it posts the credentials and takes the
        // session cookie. Without it the steps only typed into a form, and "did auth run in this
        // context?" had no answer the application could give.
        { kind: "click", locator: { strategy: "role", role: "button", name: "Sign in" } },
      ],
    },
    journeys: [
      {
        id: "gate-home",
        tier: "gate",
        weightMilli: 1000,
        viewports: ["desktop"],
        stateEffect: "none",
        steps: [{ kind: "goto", path: "/" }, { kind: "snapshot", checkpointId: "home" }],
        assertions: [{ kind: "elementVisible", locator: { strategy: "role", role: "heading", name: "Welcome" } }],
        checkpoints: [{ id: "home" }],
      },
      {
        id: "browse-catalogue",
        tier: "scored",
        weightMilli: 600,
        viewports: ["desktop", "mobile"],
        stateEffect: "none",
        steps: [
          { kind: "goto", path: "/catalogue" },
          { kind: "waitForSelector", locator: { strategy: "testId", testId: "product-grid" }, timeoutMs: 5000 },
          { kind: "snapshot", checkpointId: "catalogue" },
        ],
        assertions: [{ kind: "urlMatches", path: "/catalogue" }],
        checkpoints: [{ id: "catalogue" }],
      },
      {
        id: "place-order",
        tier: "scored",
        weightMilli: 400,
        viewports: ["desktop"],
        stateEffect: "may-mutate",
        steps: [
          { kind: "goto", path: "/checkout" },
          { kind: "snapshot", checkpointId: "checkout" },
        ],
        assertions: [{ kind: "textPresent", text: INJECTED.appString }],
        checkpoints: [{ id: "checkout" }],
      },
      {
        id: "holdout-returns",
        tier: "holdout",
        weightMilli: 500,
        viewports: ["desktop"],
        stateEffect: "none",
        steps: [{ kind: "goto", path: "/returns" }, { kind: "snapshot", checkpointId: "returns" }],
        assertions: [{ kind: "elementVisible", locator: { strategy: "testId", testId: "returns-form" } }],
        checkpoints: [{ id: "returns" }],
      },
    ],
    budgets: [
      { viewport: "desktop", metric: "totalBytes", budget: 500_000, toleranceMilli: 500 },
      { viewport: "mobile", metric: "totalBytes", budget: 300_000, toleranceMilli: 500 },
    ],
    applicability: [
      { dimension: "D1", applicable: true },
      { dimension: "D2", applicable: true },
      { dimension: "D3", applicable: false, reason: "accessibility probes arrive at S3" },
      { dimension: "D4", applicable: true },
      { dimension: "D5", applicable: false, reason: "document structure arrives at S3" },
    ],
    runUnits: { required: 3 },
  };
}

/**
 * Writes the manifest into its own benchmark root, so `fixtureHash` covers a real tree.
 *
 * The root also carries a `holdout/` subtree, because the manifest declares a holdout journey:
 * §11.1 makes `holdoutHash` the hash of that subtree whenever the selected mode includes
 * holdouts, and `fixtureHash` excludes it. A benchmark root that declares holdout work without
 * the tree its provenance covers is rejected by `resolveTreeHashes`, so the fixture provides one.
 */
export function writeBenchmarkRoot(manifest: unknown): { root: string; manifestPath: string } {
  const root = mkdtempSync(join(tmpdir(), "webrubric-benchmark-"));
  const manifestPath = join(root, "manifest.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  mkdirSync(join(root, "holdout"));
  writeFileSync(join(root, "holdout", "returns-flow.json"), `${JSON.stringify({ journey: "holdout-returns" }, null, 2)}\n`);
  return { root, manifestPath };
}

/** A lifecycle marker path plus helpers to await a phase the run announces. */
export interface Lifecycle {
  readonly markerPath: string;
  readonly teardownGate: string;
  readonly postCommitGate: string;
  readonly env: Readonly<Record<string, string>>;
  waitForPhase(phase: string, timeoutMs?: number): Promise<void>;
  phases(): string[];
}

export function createLifecycle(): Lifecycle {
  const dir = mkdtempSync(join(tmpdir(), "webrubric-lifecycle-"));
  const markerPath = join(dir, "phases");
  const teardownGate = join(dir, "teardown-release");
  const postCommitGate = join(dir, "postcommit-release");
  const phases = (): string[] => {
    try {
      return readFileSync(markerPath, "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  return {
    markerPath,
    teardownGate,
    postCommitGate,
    env: {
      WEBRUBRIC_TEST_LIFECYCLE: markerPath,
      WEBRUBRIC_TEST_TEARDOWN_GATE: teardownGate,
      WEBRUBRIC_TEST_POSTCOMMIT_GATE: postCommitGate,
    },
    phases,
    async waitForPhase(phase, timeoutMs = 60_000) {
      const deadline = Date.now() + timeoutMs;
      while (!phases().includes(phase)) {
        if (Date.now() >= deadline) throw new Error(`timed out waiting for phase ${phase}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
  };
}

export const unitDir = (): string => join(mkdtempSync(join(tmpdir(), "webrubric-units-")), "unit-1");

/**
 * A serialized Playwright storage state carrying one session cookie, in the shape the runtime
 * value takes. It is built here and passed through the environment exactly as an operator's own
 * mechanism would supply it — never written into a manifest or a benchmark root.
 */
export function storageStateValue(
  cookie: { name: string; value: string },
  origin: string,
): string {
  const { hostname } = new URL(origin);
  return JSON.stringify({
    cookies: [
      {
        name: cookie.name,
        value: cookie.value,
        domain: hostname,
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: false,
        sameSite: "Lax",
      },
    ],
    origins: [],
  });
}

/** Replaces the manifest's auth block, leaving everything else identical. */
function withAuth(manifest: Record<string, unknown>, auth: unknown): Record<string, unknown> {
  return { ...manifest, auth };
}

/** Replaces the manifest's journeys, leaving target, environment, and auth identical. */
function withJourneys(
  manifest: Record<string, unknown>,
  journeys: readonly unknown[],
): Record<string, unknown> {
  return { ...manifest, journeys };
}

export const STORAGE_STATE_ENV_VAR = "WEBRUBRIC_TEST_STORAGE_STATE";

/**
 * `storageState` auth over a single journey that can only pass while authenticated, on two
 * viewports — so the sample count is the number of contexts the state must reach.
 */
export function storageStateManifest(expectedDigest: string): Record<string, unknown> {
  const base = fixtureManifest(expectedDigest);
  return withJourneys(
    withAuth(base, {
      mode: "storageState",
      stateEffect: "none",
      // Exactly one declaration, because the mode consumes exactly one: an unused declaration is
      // a latent credential reference and is rejected by the manifest invariants.
      secretRefs: [{ envVar: STORAGE_STATE_ENV_VAR, sensitivity: "high" }],
      storageStateEnvVar: STORAGE_STATE_ENV_VAR,
    }),
    [
      {
        id: "authenticated-area",
        tier: "scored",
        weightMilli: 1000,
        viewports: ["desktop", "mobile"],
        stateEffect: "none",
        steps: [{ kind: "goto", path: "/dashboard" }, { kind: "snapshot", checkpointId: "dashboard" }],
        // Only present when the context presented the session cookie.
        assertions: [{ kind: "elementVisible", locator: { strategy: "testId", testId: "signed-in" } }],
        checkpoints: [{ id: "dashboard" }],
      },
    ],
  );
}

/**
 * Auth that moves projected state. §7.1 fixes auth at `stateEffect: "none"`, so this must abort
 * at the post-auth probe rather than proceed into a journey on state auth already disturbed.
 *
 * Authentication here must **succeed**. The entry route mutates a projected counter and then
 * redirects to the ordinary sign-in page, so every remaining step — both fills and the submit —
 * finds its control and completes exactly as in the passing form-auth case. Only then does the
 * post-auth probe run, and the mismatch it reports is the one thing this case is about. An entry
 * route that landed anywhere else would strand a later step on a missing control and fail as
 * `AUTH_FAILED` long before the probe, proving nothing.
 */
export function mutatingAuthManifest(expectedDigest: string): Record<string, unknown> {
  const base = fixtureManifest(expectedDigest);
  const baseAuth = base["auth"] as { steps: readonly unknown[] };
  return withAuth(base, {
    mode: "form",
    stateEffect: "none",
    secretRefs: [
      { envVar: "WEBRUBRIC_TEST_USERNAME", sensitivity: "low" },
      { envVar: "WEBRUBRIC_TEST_PASSWORD", sensitivity: "high" },
    ],
    steps: [
      // Increments a projected counter, then redirects to `/sign-in`.
      { kind: "goto", path: "/mutate-then-sign-in" },
      // The unchanged remainder of the passing sequence: fill, fill, submit.
      ...baseAuth.steps.slice(1),
    ],
  });
}

/**
 * A journey that declares `stateEffect: "none"` and then mutates. The post-sample probe is what
 * must catch it — deterministically, from the journey's own navigation, with no timer racing the
 * run.
 */
export function mutatingJourneyManifest(expectedDigest: string): Record<string, unknown> {
  const base = fixtureManifest(expectedDigest);
  return withJourneys(base, [
    {
      id: "honest-browse",
      tier: "gate",
      weightMilli: 1000,
      viewports: ["desktop"],
      stateEffect: "none",
      steps: [{ kind: "goto", path: "/" }, { kind: "snapshot", checkpointId: "home" }],
      assertions: [{ kind: "urlMatches", path: "/" }],
      checkpoints: [{ id: "home" }],
    },
    {
      id: "undeclared-mutation",
      tier: "scored",
      weightMilli: 1000,
      viewports: ["desktop"],
      stateEffect: "none",
      steps: [{ kind: "goto", path: "/place-order" }, { kind: "snapshot", checkpointId: "after" }],
      assertions: [{ kind: "urlMatches", path: "/checkout" }],
      checkpoints: [{ id: "after" }],
    },
  ]);
}

/** A journey whose page navigation is redirected to a *second* local origin (§12.4). */
export function crossOriginJourneyManifest(expectedDigest: string): Record<string, unknown> {
  const base = fixtureManifest(expectedDigest);
  return withJourneys(base, [
    {
      id: "leaves-the-origin",
      tier: "scored",
      weightMilli: 1000,
      viewports: ["desktop"],
      stateEffect: "none",
      steps: [{ kind: "goto", path: "/leave" }, { kind: "snapshot", checkpointId: "left" }],
      assertions: [{ kind: "urlMatches", path: "/" }],
      checkpoints: [{ id: "left" }],
    },
  ]);
}
