import { z } from "zod";
import { isSupportedKey } from "./keys.js";
import { isBoundedPath } from "./url.js";

/**
 * Manifest v1 — plan §7 and §13. This Zod schema is the single source of truth; the checked-in
 * `schema/manifest.v1.schema.json` is generated from it (`npm run generate:schema`) and a test
 * fails if the two diverge.
 *
 * Data only: no commands, no absolute paths, no external paths, no runtime target location.
 * `baseUrl` is deliberately absent — it is the runtime `--base-url` locator (§7), which is why
 * baseline and candidate can run at different URLs under one `manifestHash`.
 *
 * Journeys and auth are **separate domains**, not one shared step language. A journey step
 * cannot reference a secret, and an auth step cannot produce a checkpoint: each union admits
 * only operations whose every operand has a resolution domain in that context.
 *
 * All fractional quantities are per-mille integers so RFC 8785 canonicalization stays total
 * over the manifest without floating-point edge cases (§7, §11.1).
 */

/**
 * A stable marker on the bounded-path refinement. `load.ts` maps issues carrying it to the
 * fixed `MANIFEST_PATH_INVALID` code — the marker is authored here, never taken from input, so
 * nothing user-supplied is forwarded (§14.1).
 */
export const BOUNDED_PATH_MARKER = "WEBRUBRIC_BOUNDED_PATH";

const boundedPath = z.string().refine(isBoundedPath, { error: BOUNDED_PATH_MARKER });

/**
 * Safe tokens. Every identifier that is printed in fixed-vocabulary output, or used as a path
 * component, is drawn from a bounded grammar with no control character, whitespace, slash,
 * backslash, or dot segment.
 *
 * The `..` exclusion is expressed as a negative lookahead **inside the pattern**, not as a Zod
 * refinement, so the generated JSON Schema carries the complete grammar and artifact-only
 * consumers get the same contract the runtime enforces. Repeated separators (`a--b`, `a__b`)
 * are ordinary identifiers and are accepted.
 */
const SAFE_TOKEN = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Practical version strings — `1`, `1.0.0`, `2.1.0-rc.1`, `1.0.0+build7` — without traversal. */
const SAFE_VERSION = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9.+-]{0,31}$/;
/** Conventional POSIX environment variable names. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

const safeToken = z.string().regex(SAFE_TOKEN);
const safeVersion = z.string().regex(SAFE_VERSION);
const envVarName = z.string().regex(ENV_NAME);
/**
 * A key or chord that pinned Playwright 1.62.1 can actually resolve.
 *
 * The language is finite and *could* be written as an enumerated pattern. It is not: WebRubric
 * implements the check as an opaque Zod refinement, and the Zod-to-JSON-Schema generator this
 * project uses emits only the `minLength`/`maxLength` bounds for a refinement, not its logic.
 * Exact key validation therefore lives at `webrubric validate` by choice, and the published
 * artifact carries the coarse string bound alone. `docs/manifest.md` states the same thing.
 */
const keyChord = z.string().min(1).max(64).refine(isSupportedKey);

const identifier = safeToken;
const positiveInt = z.int().positive();
/** Free operator-authored prose that is never printed by the tool. */
const operandText = z.string().min(1).max(512);

/**
 * Semantic locators only — CSS and XPath are schema-rejected (§13). `role` carries both the role
 * and the accessible name, because a role without a name is not a semantic locator; the other
 * strategies forbid the role-only fields entirely.
 */
const locator = z.discriminatedUnion("strategy", [
  z.object({ strategy: z.literal("role"), role: safeToken, name: operandText }).strict(),
  z.object({ strategy: z.literal("label"), text: operandText }).strict(),
  z.object({ strategy: z.literal("placeholder"), text: operandText }).strict(),
  z.object({ strategy: z.literal("text"), text: operandText }).strict(),
  z.object({ strategy: z.literal("testId"), testId: safeToken }).strict(),
]);

/**
 * Journey input is operator-authored literal data. A journey may not reference a secret: there
 * is no journey-secret declaration surface, so such a reference would resolve against an
 * unchecked operator environment variable and could be typed into the application under test.
 */
const journeyValue = z.object({ source: z.literal("literal"), value: operandText }).strict();

/**
 * Auth input is a reference to a declared secret and nothing else. Secret **values** never
 * appear in a manifest: §14.1 allows an environment name and a sensitivity class only, and a
 * literal here would be a credential persisted in the benchmark root.
 */
const authValue = z.object({ source: z.literal("secretRef"), envVar: envVarName }).strict();

/**
 * The operations both domains share, parameterised by which value shape they admit. The
 * parameter is generic so each union keeps its own value type: an auth `fill` carries a secret
 * reference and a journey `fill` carries a literal, and neither widens into the other.
 */
const commonSteps = <Value extends z.ZodType>(value: Value) =>
  [
    z.object({ kind: z.literal("goto"), path: boundedPath }).strict(),
    z.object({ kind: z.literal("click"), locator }).strict(),
    z.object({ kind: z.literal("fill"), locator, value }).strict(),
    z.object({ kind: z.literal("press"), locator, key: keyChord }).strict(),
    z.object({ kind: z.literal("select"), locator, value }).strict(),
    z.object({ kind: z.literal("check"), locator }).strict(),
    z.object({ kind: z.literal("waitForUrl"), path: boundedPath }).strict(),
    z.object({ kind: z.literal("waitForSelector"), locator, timeoutMs: positiveInt }).strict(),
    z
      .object({ kind: z.literal("waitForResponseIdle"), idleMs: positiveInt, timeoutMs: positiveInt })
      .strict(),
    z.object({ kind: z.literal("scrollTo"), locator }).strict(),
    z.object({ kind: z.literal("reload") }).strict(),
  ] as const;

/**
 * Twelve journey steps: the eleven shared operations plus `snapshot`, which records the named
 * checkpoint. There is no `mutates` flag — no step-name partition is sound, so mutation is
 * declared per journey instead (§13, s3-1).
 */
const journeyStep = z.discriminatedUnion("kind", [
  ...commonSteps(journeyValue),
  z.object({ kind: z.literal("snapshot"), checkpointId: identifier }).strict(),
]);

/**
 * Auth admits the same eleven operations and **not** `snapshot`: auth declares no checkpoints,
 * so a `checkpointId` there would have no resolution domain.
 */
const authStep = z.discriminatedUnion("kind", [...commonSteps(authValue)]);

const checkpoint = z.object({ id: identifier, description: operandText.optional() }).strict();

const assertion = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("urlMatches"), path: boundedPath }).strict(),
  z.object({ kind: z.literal("elementVisible"), locator }).strict(),
  z.object({ kind: z.literal("elementHasAccessibleName"), locator, name: operandText }).strict(),
  z.object({ kind: z.literal("textPresent"), text: operandText }).strict(),
  z.object({ kind: z.literal("textAbsent"), text: operandText }).strict(),
  /** The path selects which response is judged; without it the assertion is indeterminate. */
  z
    .object({
      kind: z.literal("httpStatusIn"),
      path: boundedPath,
      statuses: z.array(z.int().min(100).max(599)).min(1),
    })
    .strict(),
  z.object({ kind: z.literal("noConsoleErrors") }).strict(),
  z.object({ kind: z.literal("noUncaughtErrors") }).strict(),
  /**
   * Captures the locator's text at the named checkpoint and compares it byte-for-byte with the
   * same locator's text after the journey's final step. There is no static expected value: the
   * assertion is that the application did not lose or alter what it showed earlier.
   */
  z.object({ kind: z.literal("dataIntegrity"), checkpointId: identifier, locator }).strict(),
]);

const stateEffect = z.enum(["none", "may-mutate"]);

const journey = z
  .object({
    id: identifier,
    tier: z.enum(["gate", "scored", "holdout"]),
    weightMilli: positiveInt,
    viewports: z.array(identifier).min(1),
    /** Required on every executable tier — gate, scored, and holdout (§7, s4-1). */
    stateEffect,
    steps: z.array(journeyStep).min(1),
    assertions: z.array(assertion),
    /**
     * May be empty. Every declared id must be produced by exactly one `snapshot`, and when D3 or
     * D5 is applicable a scored journey's last step must be a `snapshot`, which is what gives the
     * mandatory final state a stable identity (§7.2). Enforced in `invariants.ts`.
     */
    checkpoints: z.array(checkpoint),
  })
  .strict();

const viewport = z
  .object({ name: identifier, width: positiveInt, height: positiveInt, dprMilli: positiveInt })
  .strict();

const environment = z
  .object({
    /** Full ref including the @sha256 digest (§7). */
    containerImage: z.string().regex(/^[\w./\-:]+@sha256:[0-9a-f]{64}$/, { error: "digest-pinned image ref" }),
    locale: z.string().regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/),
    timezoneId: z.string().regex(/^[A-Za-z][A-Za-z0-9_+\-]*(\/[A-Za-z0-9_+\-]+)*$/),
    colorScheme: z.enum(["light", "dark", "no-preference"]),
    reducedMotion: z.enum(["reduce", "no-preference"]),
    forcedColors: z.enum(["active", "none"]),
    viewports: z.array(viewport).min(1),
    fixedClock: z.iso.datetime().nullable(),
  })
  .strict();

const preparedState = z
  .object({
    expectedDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    probe: z
      .object({
        method: z.literal("GET"),
        path: boundedPath,
        /** RFC 6901 pointers; uniqueness and canonical order are enforced in invariants.ts. */
        pointers: z.array(z.string().regex(/^(?:\/(?:[^/~]|~[01])*)+$/).max(256)).min(1),
      })
      .strict(),
  })
  .strict();

const target = z
  .object({
    readinessPath: boundedPath,
    expectStatus: z.int().min(100).max(599),
    timeoutMs: positiveInt,
    pollMs: positiveInt,
    preparedState,
  })
  .strict();

const secretRef = z.object({ envVar: envVarName, sensitivity: z.enum(["low", "high"]) }).strict();

/**
 * Auth modes are distinct contracts, not one shape with optional fields.
 *
 * - `form` drives a declarative step sequence whose every input operand is a declared secret
 *   reference.
 * - `storageState` performs no steps; it names the environment variable carrying the stored
 *   state, which must itself be declared. Nothing here reads a file, a path, or a command: the
 *   manifest carries the variable's *name*, and `run` decodes its runtime value and applies it to
 *   every fresh sample context.
 *
 * `stateEffect: "may-mutate"` is schema-rejected in both configured modes: auth runs before
 * every sample, so a mutating auth would mutate once per sample (§7.1, s4-1).
 */
const auth = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("none") }).strict(),
  z
    .object({
      mode: z.literal("form"),
      stateEffect: z.literal("none"),
      secretRefs: z.array(secretRef).min(1),
      steps: z.array(authStep).min(1),
    })
    .strict(),
  z
    .object({
      mode: z.literal("storageState"),
      stateEffect: z.literal("none"),
      secretRefs: z.array(secretRef).min(1),
      storageStateEnvVar: envVarName,
    })
    .strict(),
]);

/** The approved metric set (§12.2). An unknown metric could otherwise satisfy D4's domain. */
const budgetMetric = z.enum([
  "jsBytes",
  "cssBytes",
  "imageBytes",
  "totalBytes",
  "requestCount",
  "domNodeCount",
]);

const budget = z
  .object({
    viewport: identifier,
    metric: budgetMetric,
    budget: positiveInt,
    toleranceMilli: positiveInt,
  })
  .strict();

const applicabilityEntry = z
  .object({
    dimension: z.enum(["D1", "D2", "D3", "D4", "D5"]),
    applicable: z.boolean(),
    reason: operandText.optional(),
  })
  .strict();

export const manifestSchema = z
  .object({
    manifestVersion: z.literal("1"),
    appId: identifier,
    /** Both components are lexically contained; resolution to a shipped rubric arrives at S5. */
    rubric: z.object({ id: identifier, version: safeVersion }).strict(),
    /** Required, and exactly this value; any other or absent is an error (§6.2, §7). */
    dataClass: z.literal("disposable"),
    target,
    environment,
    auth: auth.optional(),
    journeys: z.array(journey).min(1),
    budgets: z.array(budget).default([]),
    applicability: z.array(applicabilityEntry).length(5),
    /** Required; rejected only when absent, even, non-integer, or < 1 (§7, s3-8). */
    runUnits: z
      .object({ required: z.int().positive().refine((value) => value % 2 === 1, { error: "odd" }) })
      .strict(),
  })
  .strict();

export type Manifest = z.infer<typeof manifestSchema>;
export type Journey = z.infer<typeof journey>;
export type JourneyStep = z.infer<typeof journeyStep>;
export type AuthStep = z.infer<typeof authStep>;
export type Assertion = z.infer<typeof assertion>;
export type Viewport = z.infer<typeof viewport>;

export const MANIFEST_SCHEMA_ID = "https://virtunet.example/webrubric/schema/manifest.v1.schema.json";

/** The published JSON Schema, generated from the runtime validator so the two cannot drift. */
export function manifestJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(manifestSchema, { target: "draft-2020-12", io: "input" }) as Record<string, unknown>;
}
