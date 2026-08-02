import { describe, expect, it } from "vitest";
import { ValidationFailure, type ValidationCode } from "../src/manifest/errors.js";
import { loadManifestFromBytes } from "../src/manifest/load.js";
import { VALID_ENV, mutate, validManifest } from "./support/manifest.js";

/**
 * Exhaustive public-loader contract table (L4).
 *
 * For every variant of every union **as the contract currently enumerates them** — 12 journey
 * steps, 11 auth steps, 9 assertions, 5 locators, 3 auth modes — this asserts three things
 * through `loadManifestFromBytes`:
 *
 *   1. the complete shape validates;
 *   2. dropping each required operand in turn is rejected;
 *   3. adding an operand the variant does not define is rejected.
 *
 * Nothing here inspects schema internals; every case goes through the public loader and its
 * fixed error vocabulary.
 *
 * The variant counts below are assertions about the **current** contract, not a mechanism: they
 * are hand-maintained lists, so adding a kind to the schema does not by itself fail this file
 * until its table entry is added. The count assertions exist to make that omission visible in
 * review, not to prove future completeness.
 */

const encode = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

const load = (value: unknown) =>
  loadManifestFromBytes(encode(value), { includeHoldout: false, env: { ...VALID_ENV } });

function codesFor(value: unknown): ValidationCode[] {
  try {
    load(value);
  } catch (error) {
    if (error instanceof ValidationFailure) return error.findings.map((f) => f.code);
    throw error;
  }
  throw new Error("expected rejection, but the manifest validated");
}

const ROLE_LOCATOR = { strategy: "role", role: "button", name: "Continue" } as const;
const TEST_ID_LOCATOR = { strategy: "testId", testId: "grid" } as const;

/**
 * Installs `steps` as the whole step list of the scored `browse-catalogue` journey, keeping the
 * journey's own final snapshot last so the unrelated final-state rule stays satisfied.
 */
const withJourneySteps = (steps: readonly unknown[]) =>
  mutate((m) => {
    m.journeys[1].steps = [...steps, { kind: "snapshot", checkpointId: "catalogue-listed" }];
  });

const withJourneyAssertion = (assertion: unknown) =>
  mutate((m) => {
    m.journeys[1].assertions = [assertion];
  });

const withLocator = (locator: unknown) =>
  mutate((m) => {
    m.journeys[1].assertions = [{ kind: "elementVisible", locator }];
  });

const withAuthSteps = (steps: readonly unknown[]) =>
  mutate((m) => {
    m.auth.steps = [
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
      ...steps,
    ];
  });

interface Variant {
  readonly name: string;
  /** A complete, valid instance of the variant. */
  readonly complete: Record<string, unknown>;
  /** Operands that may each be dropped to produce a rejection. */
  readonly required: readonly string[];
  /** One operand this variant does not define. */
  readonly irrelevant: string;
}

const drop = (value: Record<string, unknown>, key: string): Record<string, unknown> => {
  const copy = { ...value };
  delete copy[key];
  return copy;
};

const add = (value: Record<string, unknown>, key: string): Record<string, unknown> => ({
  ...value,
  [key]: key === "statuses" ? [200] : "unexpected",
});

/** 12 journey steps. */
const JOURNEY_STEPS: readonly Variant[] = [
  { name: "goto", complete: { kind: "goto", path: "/catalogue" }, required: ["path"], irrelevant: "locator" },
  { name: "click", complete: { kind: "click", locator: ROLE_LOCATOR }, required: ["locator"], irrelevant: "path" },
  {
    name: "fill",
    complete: { kind: "fill", locator: TEST_ID_LOCATOR, value: { source: "literal", value: "x" } },
    required: ["locator", "value"],
    irrelevant: "path",
  },
  {
    name: "press",
    complete: { kind: "press", locator: TEST_ID_LOCATOR, key: "Control+A" },
    required: ["locator", "key"],
    irrelevant: "value",
  },
  {
    name: "select",
    complete: { kind: "select", locator: TEST_ID_LOCATOR, value: { source: "literal", value: "eu" } },
    required: ["locator", "value"],
    irrelevant: "key",
  },
  { name: "check", complete: { kind: "check", locator: TEST_ID_LOCATOR }, required: ["locator"], irrelevant: "value" },
  {
    name: "waitForUrl",
    complete: { kind: "waitForUrl", path: "/catalogue" },
    required: ["path"],
    irrelevant: "locator",
  },
  {
    name: "waitForSelector",
    complete: { kind: "waitForSelector", locator: TEST_ID_LOCATOR, timeoutMs: 5000 },
    required: ["locator", "timeoutMs"],
    irrelevant: "path",
  },
  {
    name: "waitForResponseIdle",
    complete: { kind: "waitForResponseIdle", idleMs: 500, timeoutMs: 5000 },
    required: ["idleMs", "timeoutMs"],
    irrelevant: "locator",
  },
  {
    name: "scrollTo",
    complete: { kind: "scrollTo", locator: TEST_ID_LOCATOR },
    required: ["locator"],
    irrelevant: "path",
  },
  { name: "reload", complete: { kind: "reload" }, required: [], irrelevant: "path" },
  {
    name: "snapshot",
    complete: { kind: "snapshot", checkpointId: "extra-checkpoint" },
    required: ["checkpointId"],
    irrelevant: "locator",
  },
];

describe("journey step variants", () => {
  it("covers every journey step kind exactly once", () => {
    expect(JOURNEY_STEPS).toHaveLength(12);
    expect(new Set(JOURNEY_STEPS.map((v) => v.name)).size).toBe(12);
  });

  it.each(JOURNEY_STEPS)("$name accepts its complete shape", (variant) => {
    const manifest = withJourneySteps([{ kind: "goto", path: "/catalogue" }, variant.complete]);
    if (variant.name === "snapshot") {
      (manifest as any).journeys[1].checkpoints.push({ id: "extra-checkpoint" });
    }
    expect(() => load(manifest)).not.toThrow();
  });

  it.each(JOURNEY_STEPS.filter((v) => v.required.length > 0))(
    "$name rejects each missing operand",
    (variant) => {
      for (const operand of variant.required) {
        const manifest = withJourneySteps([
          { kind: "goto", path: "/catalogue" },
          drop(variant.complete, operand),
        ]);
        expect(codesFor(manifest), `${variant.name} without ${operand}`).toContain("MANIFEST_SCHEMA_INVALID");
      }
    },
  );

  it.each(JOURNEY_STEPS)("$name rejects an irrelevant operand", (variant) => {
    const manifest = withJourneySteps([
      { kind: "goto", path: "/catalogue" },
      add(variant.complete, variant.irrelevant),
    ]);
    expect(codesFor(manifest)).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it("rejects a journey value that references a secret", () => {
    const manifest = withJourneySteps([
      { kind: "fill", locator: TEST_ID_LOCATOR, value: { source: "secretRef", envVar: "ANY_SECRET" } },
    ]);
    expect(codesFor(manifest)).toContain("MANIFEST_SCHEMA_INVALID");
  });
});

/** 11 auth steps — the journey set minus `snapshot`, with secret-reference values. */
const AUTH_STEPS: readonly Variant[] = JOURNEY_STEPS.filter((v) => v.name !== "snapshot").map((variant) =>
  variant.name === "fill" || variant.name === "select"
    ? {
        ...variant,
        complete: {
          ...variant.complete,
          value: { source: "secretRef", envVar: "WEBRUBRIC_TEST_PASSWORD" },
        },
      }
    : variant,
);

describe("auth step variants", () => {
  it("covers every auth step kind exactly once and excludes snapshot", () => {
    expect(AUTH_STEPS).toHaveLength(11);
    expect(AUTH_STEPS.map((v) => v.name)).not.toContain("snapshot");
  });

  it.each(AUTH_STEPS)("$name accepts its complete shape in auth", (variant) => {
    expect(() => load(withAuthSteps([variant.complete]))).not.toThrow();
  });

  it.each(AUTH_STEPS.filter((v) => v.required.length > 0))("$name rejects each missing operand in auth", (variant) => {
    for (const operand of variant.required) {
      expect(codesFor(withAuthSteps([drop(variant.complete, operand)])), `${variant.name}/${operand}`).toContain(
        "MANIFEST_SCHEMA_INVALID",
      );
    }
  });

  it.each(AUTH_STEPS)("$name rejects an irrelevant operand in auth", (variant) => {
    expect(codesFor(withAuthSteps([add(variant.complete, variant.irrelevant)]))).toContain(
      "MANIFEST_SCHEMA_INVALID",
    );
  });

  it("rejects snapshot in auth, which has no checkpoint domain", () => {
    expect(codesFor(withAuthSteps([{ kind: "snapshot", checkpointId: "anything" }]))).toContain(
      "MANIFEST_SCHEMA_INVALID",
    );
  });

  it("rejects a literal auth value", () => {
    expect(
      codesFor(
        withAuthSteps([
          { kind: "fill", locator: TEST_ID_LOCATOR, value: { source: "literal", value: "hunter2" } },
        ]),
      ),
    ).toContain("MANIFEST_SCHEMA_INVALID");
  });
});

/** 9 assertions. */
const ASSERTIONS: readonly Variant[] = [
  { name: "urlMatches", complete: { kind: "urlMatches", path: "/catalogue" }, required: ["path"], irrelevant: "locator" },
  {
    name: "elementVisible",
    complete: { kind: "elementVisible", locator: TEST_ID_LOCATOR },
    required: ["locator"],
    irrelevant: "text",
  },
  {
    name: "elementHasAccessibleName",
    complete: { kind: "elementHasAccessibleName", locator: TEST_ID_LOCATOR, name: "Grid" },
    required: ["locator", "name"],
    irrelevant: "path",
  },
  { name: "textPresent", complete: { kind: "textPresent", text: "In stock" }, required: ["text"], irrelevant: "locator" },
  { name: "textAbsent", complete: { kind: "textAbsent", text: "Error" }, required: ["text"], irrelevant: "locator" },
  {
    name: "httpStatusIn",
    complete: { kind: "httpStatusIn", path: "/catalogue", statuses: [200, 304] },
    required: ["path", "statuses"],
    irrelevant: "locator",
  },
  { name: "noConsoleErrors", complete: { kind: "noConsoleErrors" }, required: [], irrelevant: "locator" },
  { name: "noUncaughtErrors", complete: { kind: "noUncaughtErrors" }, required: [], irrelevant: "text" },
  {
    name: "dataIntegrity",
    complete: { kind: "dataIntegrity", checkpointId: "catalogue-listed", locator: TEST_ID_LOCATOR },
    required: ["checkpointId", "locator"],
    irrelevant: "text",
  },
];

describe("assertion variants", () => {
  it("covers every assertion kind exactly once", () => {
    expect(ASSERTIONS).toHaveLength(9);
    expect(new Set(ASSERTIONS.map((v) => v.name)).size).toBe(9);
  });

  it.each(ASSERTIONS)("$name accepts its complete shape", (variant) => {
    // `dataIntegrity` needs a non-final source checkpoint, which the fixture journey provides
    // only if its snapshot is not last; place an extra trailing snapshot for that one case.
    const manifest =
      variant.name === "dataIntegrity"
        ? mutate((m) => {
            m.journeys[1].steps.push({ kind: "snapshot", checkpointId: "catalogue-final" });
            m.journeys[1].checkpoints.push({ id: "catalogue-final" });
            m.journeys[1].assertions = [variant.complete];
          })
        : withJourneyAssertion(variant.complete);
    expect(() => load(manifest)).not.toThrow();
  });

  it.each(ASSERTIONS.filter((v) => v.required.length > 0))("$name rejects each missing operand", (variant) => {
    for (const operand of variant.required) {
      expect(codesFor(withJourneyAssertion(drop(variant.complete, operand))), `${variant.name}/${operand}`).toContain(
        "MANIFEST_SCHEMA_INVALID",
      );
    }
  });

  it.each(ASSERTIONS)("$name rejects an irrelevant operand", (variant) => {
    expect(codesFor(withJourneyAssertion(add(variant.complete, variant.irrelevant)))).toContain(
      "MANIFEST_SCHEMA_INVALID",
    );
  });
});

/** 5 locators. */
const LOCATORS: readonly Variant[] = [
  {
    name: "role",
    complete: { strategy: "role", role: "button", name: "Continue" },
    required: ["role", "name"],
    irrelevant: "text",
  },
  { name: "label", complete: { strategy: "label", text: "Email" }, required: ["text"], irrelevant: "name" },
  {
    name: "placeholder",
    complete: { strategy: "placeholder", text: "Search products" },
    required: ["text"],
    irrelevant: "role",
  },
  { name: "text", complete: { strategy: "text", text: "Next page" }, required: ["text"], irrelevant: "testId" },
  { name: "testId", complete: { strategy: "testId", testId: "grid" }, required: ["testId"], irrelevant: "name" },
];

describe("locator variants", () => {
  it("covers every locator strategy exactly once", () => {
    expect(LOCATORS).toHaveLength(5);
    expect(new Set(LOCATORS.map((v) => v.name)).size).toBe(5);
  });

  it.each(LOCATORS)("$name accepts its complete shape", (variant) => {
    expect(() => load(withLocator(variant.complete))).not.toThrow();
  });

  it.each(LOCATORS)("$name rejects each missing operand", (variant) => {
    for (const operand of variant.required) {
      expect(codesFor(withLocator(drop(variant.complete, operand))), `${variant.name}/${operand}`).toContain(
        "MANIFEST_SCHEMA_INVALID",
      );
    }
  });

  it.each(LOCATORS)("$name rejects an irrelevant operand", (variant) => {
    expect(codesFor(withLocator(add(variant.complete, variant.irrelevant)))).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it("rejects CSS and XPath strategies", () => {
    for (const strategy of ["css", "xpath"]) {
      expect(codesFor(withLocator({ strategy, value: ".btn" }))).toContain("MANIFEST_SCHEMA_INVALID");
    }
  });
});

/** 3 auth modes. */
describe("auth mode variants", () => {
  const STORAGE_STATE = {
    mode: "storageState",
    stateEffect: "none",
    secretRefs: [{ envVar: "WEBRUBRIC_TEST_PASSWORD", sensitivity: "high" }],
    storageStateEnvVar: "WEBRUBRIC_TEST_PASSWORD",
  } as const;

  it("accepts mode none", () => {
    expect(() => load(mutate((m) => (m.auth = { mode: "none" })))).not.toThrow();
  });

  it("accepts an absent auth block", () => {
    expect(() => load(mutate((m) => delete m.auth))).not.toThrow();
  });

  it("accepts mode form, which the positive control uses", () => {
    expect(() => load(validManifest())).not.toThrow();
  });

  it("accepts mode storageState", () => {
    expect(() => load(mutate((m) => (m.auth = { ...STORAGE_STATE })))).not.toThrow();
  });

  it.each([
    ["none carrying secretRefs", { mode: "none", secretRefs: [] }],
    ["form without steps", { mode: "form", stateEffect: "none", secretRefs: [{ envVar: "A", sensitivity: "low" }] }],
    ["form without secretRefs", { mode: "form", stateEffect: "none", steps: [{ kind: "reload" }] }],
    ["form carrying storageStateEnvVar", { mode: "form", stateEffect: "none", secretRefs: [{ envVar: "A", sensitivity: "low" }], steps: [{ kind: "reload" }], storageStateEnvVar: "A" }],
    ["storageState without storageStateEnvVar", { mode: "storageState", stateEffect: "none", secretRefs: [{ envVar: "A", sensitivity: "low" }] }],
    ["storageState carrying steps", { ...STORAGE_STATE, steps: [{ kind: "reload" }] }],
    ["a configured mode without stateEffect", { mode: "form", secretRefs: [{ envVar: "A", sensitivity: "low" }], steps: [{ kind: "reload" }] }],
    ["may-mutate auth", { ...STORAGE_STATE, stateEffect: "may-mutate" }],
    ["an unknown mode", { mode: "oauth", stateEffect: "none" }],
  ])("rejects %s", (_name, auth) => {
    expect(codesFor(mutate((m) => (m.auth = auth)))).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it.each([
    ["storageState without secretRefs", { mode: "storageState", stateEffect: "none", storageStateEnvVar: "WEBRUBRIC_TEST_PASSWORD" }],
    ["storageState with empty secretRefs", { ...STORAGE_STATE, secretRefs: [] }],
    ["storageState without stateEffect", { mode: "storageState", secretRefs: [{ envVar: "A", sensitivity: "low" }], storageStateEnvVar: "A" }],
    ["auth without a mode discriminator", { stateEffect: "none", secretRefs: [{ envVar: "A", sensitivity: "low" }], steps: [{ kind: "reload" }] }],
    ["form with empty secretRefs", { mode: "form", stateEffect: "none", secretRefs: [], steps: [{ kind: "reload" }] }],
    ["form with empty steps", { mode: "form", stateEffect: "none", secretRefs: [{ envVar: "A", sensitivity: "low" }], steps: [] }],
    ["a secretRef without sensitivity", { mode: "storageState", stateEffect: "none", secretRefs: [{ envVar: "A" }], storageStateEnvVar: "A" }],
    ["a secretRef without envVar", { mode: "storageState", stateEffect: "none", secretRefs: [{ sensitivity: "low" }], storageStateEnvVar: "A" }],
  ])("rejects %s", (_name, auth) => {
    expect(codesFor(mutate((m) => (m.auth = auth)))).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it("rejects a storageState variable that is not declared", () => {
    expect(
      codesFor(mutate((m) => (m.auth = { ...STORAGE_STATE, storageStateEnvVar: "WEBRUBRIC_OTHER" }))),
    ).toContain("AUTH_SECRET_UNDECLARED");
  });
});
