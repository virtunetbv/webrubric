import { describe, expect, it } from "vitest";
import { ValidationFailure, type ValidationCode } from "../src/manifest/errors.js";
import { loadManifestFromBytes } from "../src/manifest/load.js";
import { isBoundedPath, parseBaseUrl, resolveSameOrigin } from "../src/manifest/url.js";
import { VALID_ENV, mutate, validManifest } from "./support/manifest.js";

const encode = (value: unknown): Uint8Array =>
  new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

function load(value: unknown, includeHoldout = false) {
  return loadManifestFromBytes(encode(value), { includeHoldout, env: VALID_ENV });
}

/** Returns the fixed codes a manifest is rejected with, or throws if it validates. */
function codesFor(value: unknown, includeHoldout = false): ValidationCode[] {
  try {
    load(value, includeHoldout);
  } catch (error) {
    if (error instanceof ValidationFailure) return error.findings.map((finding) => finding.code);
    throw error;
  }
  throw new Error("expected the manifest to be rejected, but it validated");
}

describe("the positive control", () => {
  it("validates and expands the schedule with the mutating sample last (§7.1)", () => {
    const loaded = load(validManifest());
    expect(loaded.schedule.holdoutMode).toBe("excluded");
    expect(loaded.schedule.samples.map((sample) => `${sample.journeyId}@${sample.viewportName}`)).toEqual([
      "gate-home-loads@desktop",
      "browse-catalogue@desktop",
      "browse-catalogue@mobile",
      "place-order@desktop",
    ]);
    expect(loaded.schedule.samples.at(-1)?.stateEffect).toBe("may-mutate");
    expect(loaded.manifestHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

/** Plan §18 S1 — structural. */
describe("structural rejections", () => {
  it("rejects an unknown field", () => {
    expect(codesFor(mutate((m) => (m.unexpectedField = true)))).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it("rejects applicable:false without a reason", () => {
    expect(codesFor(mutate((m) => (m.applicability[4].reason = undefined)))).toContain(
      "APPLICABILITY_REASON_MISSING",
    );
  });

  it("rejects a CSS locator and an XPath locator", () => {
    for (const strategy of ["css", "xpath"]) {
      expect(
        codesFor(mutate((m) => (m.journeys[0].assertions[0].locator = { strategy, value: ".btn" }))),
      ).toContain("MANIFEST_SCHEMA_INVALID");
    }
  });

  it("rejects a rubric that resolves inside the candidate tree", () => {
    // Lexical containment now lives in the safe-token grammar, so both rubric components are
    // rejected at the schema layer rather than by a later invariant (S1-M2).
    expect(codesFor(mutate((m) => (m.rubric.id = "../candidate/rubric")))).toContain(
      "MANIFEST_SCHEMA_INVALID",
    );
    expect(codesFor(mutate((m) => (m.rubric.version = "../candidate/rubric")))).toContain(
      "MANIFEST_SCHEMA_INVALID",
    );
  });

  it("rejects dataClass absent or not exactly disposable", () => {
    expect(codesFor(mutate((m) => delete m.dataClass))).toContain("MANIFEST_SCHEMA_INVALID");
    expect(codesFor(mutate((m) => (m.dataClass = "production")))).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it("rejects runUnits absent, even, non-integer, or < 1 while accepting a valid odd required", () => {
    expect(codesFor(mutate((m) => delete m.runUnits))).toContain("MANIFEST_SCHEMA_INVALID");
    for (const required of [2, 0, -1]) {
      expect(codesFor(mutate((m) => (m.runUnits.required = required)))).toContain("MANIFEST_SCHEMA_INVALID");
    }
    // A non-integer never reaches the schema: the strict I-JSON parser rejects it first,
    // because the hashed domain is integers only (§11.1).
    expect(codesFor(mutate((m) => (m.runUnits.required = 1.5)))).toContain("MANIFEST_NOT_IJSON");
    for (const required of [1, 3, 5]) {
      expect(load(mutate((m) => (m.runUnits.required = required))).manifest.runUnits.required).toBe(required);
    }
  });

  it("rejects a missing stateEffect on each executable tier in turn", () => {
    for (const tier of ["gate", "scored", "holdout"] as const) {
      const codes = codesFor(
        mutate((m) => {
          const journey = m.journeys.find((entry: { tier: string }) => entry.tier === tier);
          delete journey.stateEffect;
        }),
        true,
      );
      expect(codes, `tier ${tier}`).toContain("MANIFEST_SCHEMA_INVALID");
    }
  });

  it("rejects a declared secret shorter than 8 characters, and an absent one", () => {
    const manifest = validManifest();
    expect(() =>
      loadManifestFromBytes(encode(manifest), {
        includeHoldout: false,
        env: { WEBRUBRIC_TEST_PASSWORD: "short" },
      }),
    ).toThrowError(ValidationFailure);
    try {
      loadManifestFromBytes(encode(manifest), { includeHoldout: false, env: { WEBRUBRIC_TEST_PASSWORD: "short" } });
    } catch (error) {
      expect((error as ValidationFailure).findings.map((f) => f.code)).toContain("SECRET_TOO_SHORT");
    }
    try {
      loadManifestFromBytes(encode(manifest), { includeHoldout: false, env: {} });
    } catch (error) {
      expect((error as ValidationFailure).findings.map((f) => f.code)).toContain("SECRET_ABSENT");
    }
  });

  it("requires at least one scored journey", () => {
    expect(
      codesFor(
        mutate((m) => {
          m.journeys = m.journeys.filter((j: { tier: string }) => j.tier !== "scored");
        }),
      ),
    ).toContain("NO_SCORED_JOURNEY");
  });
});

/** Plan §18 S1 — domain, one rejection case each (s2-4, s3-7). */
describe("domain rejections", () => {
  it("rejects all five dimensions non-applicable", () => {
    const codes = codesFor(
      mutate((m) => {
        m.applicability = m.applicability.map((entry: { dimension: string }) => ({
          dimension: entry.dimension,
          applicable: false,
          reason: "not required",
        }));
      }),
    );
    expect(codes).toContain("APPLICABILITY_FLOOR");
  });

  it("rejects weightMilli of 0 and a negative weightMilli", () => {
    for (const weight of [0, -100]) {
      expect(codesFor(mutate((m) => (m.journeys[1].weightMilli = weight)))).toContain(
        "MANIFEST_SCHEMA_INVALID",
      );
    }
  });

  it("rejects an empty journey viewport list", () => {
    expect(codesFor(mutate((m) => (m.journeys[1].viewports = [])))).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it("rejects a duplicate viewport name", () => {
    expect(
      codesFor(mutate((m) => m.environment.viewports.push({ ...m.environment.viewports[0] }))),
    ).toContain("VIEWPORT_NAME_DUPLICATE");
  });

  it("rejects a journey viewport absent from environment.viewports", () => {
    expect(codesFor(mutate((m) => (m.journeys[1].viewports = ["tablet"])))).toContain(
      "JOURNEY_VIEWPORT_UNDECLARED",
    );
  });

  it("rejects a scored (j,v) with zero assertions while D1 applies", () => {
    expect(codesFor(mutate((m) => (m.journeys[1].assertions = [])))).toContain(
      "ASSERTIONS_REQUIRED_FOR_D1",
    );
  });

  it("rejects a scored (j,v) with no budgeted metric while D4 applies", () => {
    expect(
      codesFor(mutate((m) => (m.budgets = m.budgets.filter((b: { viewport: string }) => b.viewport !== "mobile")))),
    ).toContain("BUDGET_REQUIRED_FOR_D4");
  });

  it("rejects a budget of 0 and a toleranceMilli of 0", () => {
    expect(codesFor(mutate((m) => (m.budgets[0].budget = 0)))).toContain("MANIFEST_SCHEMA_INVALID");
    expect(codesFor(mutate((m) => (m.budgets[0].toleranceMilli = 0)))).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it("rejects a scored (j,v) with no checkpoints while D3 or D5 applies", () => {
    // Checkpoints may now be absent in general; the requirement is conditional on an applicable
    // D3/D5 scored sample (S1-M1).
    expect(codesFor(mutate((m) => (m.journeys[1].checkpoints = [])))).toContain("CHECKPOINTS_REQUIRED");
  });
});

/** Plan §18 S1 — schedule (s3-1, s4-1), all through the public loader before any browser opens. */
describe("selected-schedule expansion", () => {
  const twoViewportMutator = () =>
    mutate((m) => {
      m.journeys[2].viewports = ["desktop", "mobile"];
    });

  it("rejects one may-mutate journey selected for two viewports", () => {
    expect(codesFor(twoViewportMutator())).toContain("SCHEDULE_MULTIPLE_MUTATORS");
  });

  it("rejects two may-mutate journeys", () => {
    expect(codesFor(mutate((m) => (m.journeys[1].stateEffect = "may-mutate")))).toContain(
      "SCHEDULE_MULTIPLE_MUTATORS",
    );
  });

  it("rejects a may-mutate gate journey plus a may-mutate scored journey", () => {
    expect(codesFor(mutate((m) => (m.journeys[0].stateEffect = "may-mutate")))).toContain(
      "SCHEDULE_MULTIPLE_MUTATORS",
    );
  });

  it("accepts a single may-mutate journey at one viewport and schedules it last", () => {
    const loaded = load(validManifest());
    expect(loaded.schedule.samples.filter((s) => s.stateEffect === "may-mutate")).toHaveLength(1);
    expect(loaded.schedule.samples.at(-1)?.journeyId).toBe("place-order");
  });

  it("rejects an included-holdout may-mutate journey at two viewports under --include-holdout", () => {
    const manifest = mutate((m) => {
      m.journeys[2].stateEffect = "none";
      m.journeys[3].stateEffect = "may-mutate";
      m.journeys[3].viewports = ["desktop", "mobile"];
    });
    expect(codesFor(manifest, true)).toContain("SCHEDULE_MULTIPLE_MUTATORS");
    // Without the flag the holdout sample is absent from the selection entirely.
    expect(load(manifest, false).schedule.samples.some((s) => s.tier === "holdout")).toBe(false);
  });

  it("rejects a public plus a holdout may-mutate journey together, but accepts it without the flag", () => {
    const manifest = mutate((m) => {
      m.journeys[3].stateEffect = "may-mutate";
    });
    expect(codesFor(manifest, true)).toContain("SCHEDULE_MULTIPLE_MUTATORS");
    expect(load(manifest, false).schedule.samples).toHaveLength(4);
  });

  it("rejects auth declaring stateEffect may-mutate", () => {
    expect(codesFor(mutate((m) => (m.auth.stateEffect = "may-mutate")))).toContain(
      "MANIFEST_SCHEMA_INVALID",
    );
  });

  it("includes holdout samples only with --include-holdout", () => {
    const withFlag = load(validManifest(), true).schedule;
    const withoutFlag = load(validManifest(), false).schedule;
    expect(withFlag.holdoutMode).toBe("included");
    expect(withFlag.samples.map((s) => s.journeyId)).toContain("holdout-returns-flow");
    expect(withoutFlag.holdoutMode).toBe("excluded");
    expect(withoutFlag.samples.map((s) => s.journeyId)).not.toContain("holdout-returns-flow");
  });
});

/** Plan §18 S1 — path grammar (s3-2), through public behavior rather than helper shapes. */
describe("the URL boundary", () => {
  const REJECTED_PATHS = [
    "//external.example/x",
    "https://external.example/x",
    "/a\\b",
    "/a/../b",
    "/a/%2e%2e/b",
    "/a%2Fb",
    "/a?q=1",
    "/a#f",
    "/user@host",
    `/a${String.fromCharCode(0)}b`,
  ];

  it.each(REJECTED_PATHS)("rejects %j as a manifest path", (path) => {
    expect(isBoundedPath(path)).toBe(false);
    expect(codesFor(mutate((m) => (m.target.readinessPath = path)))).toContain("MANIFEST_PATH_INVALID");
  });

  it("rejects the same paths in a journey step", () => {
    for (const path of REJECTED_PATHS) {
      expect(codesFor(mutate((m) => (m.journeys[1].steps[0].path = path)))).toContain(
        "MANIFEST_PATH_INVALID",
      );
    }
  });

  it("accepts ordinary bounded paths", () => {
    for (const path of ["/", "/healthz", "/a/b/c", "/items/42", "/a%20b"]) {
      expect(isBoundedPath(path), path).toBe(true);
    }
  });

  it("rejects a --base-url with userinfo, a query, a fragment, a non-root path, or file:", () => {
    for (const value of [
      "https://user:pw@app.example/",
      "https://app.example/?q=1",
      "https://app.example/#f",
      "https://app.example/app",
      "file:///tmp/x",
      "not a url",
    ]) {
      expect(parseBaseUrl(value), value).toBeNull();
    }
    expect(parseBaseUrl("https://app.example/")).not.toBeNull();
    expect(parseBaseUrl("http://localhost:3000/")).not.toBeNull();
  });

  it("asserts the post-resolution origin, which is the half the grammar cannot cover", () => {
    const base = parseBaseUrl("https://app.example/") as URL;
    expect(resolveSameOrigin(base, "/catalogue")?.href).toBe("https://app.example/catalogue");
    expect(resolveSameOrigin(base, "//external.example/x")).toBeNull();
  });
});

/** Plan §18 S1 — hashing (s3-6). */
describe("manifestHash", () => {
  it("is stable under key reordering, whitespace, and equivalent unicode escapes", () => {
    const manifest = validManifest();
    const reordered = Object.fromEntries(Object.entries(manifest).reverse());
    const spaced = JSON.stringify(manifest, null, 4);
    const escaped = JSON.stringify(manifest).replace(/Amsterdam/, "Amster\\u0064am");
    const base = load(manifest).manifestHash;
    expect(load(reordered).manifestHash).toBe(base);
    expect(load(spaced).manifestHash).toBe(base);
    expect(load(escaped).manifestHash).toBe(base);
  });

  it("changes on any value change", () => {
    const base = load(validManifest()).manifestHash;
    expect(load(mutate((m) => (m.appId = "acme-storefront-2"))).manifestHash).not.toBe(base);
    expect(load(mutate((m) => (m.journeys[1].weightMilli = 601))).manifestHash).not.toBe(base);
  });

  it("is unchanged across two --base-url values, because baseUrl is not a manifest field", () => {
    // The manifest carries no runtime locator at all; adding one is a schema error.
    expect(codesFor(mutate((m) => (m.baseUrl = "https://a.example/")))).toContain(
      "MANIFEST_SCHEMA_INVALID",
    );
    const first = load(validManifest()).manifestHash;
    const second = load(validManifest()).manifestHash;
    expect(first).toBe(second);
  });

  it("rejects manifests the strict I-JSON parser refuses", () => {
    const text = JSON.stringify(validManifest());
    expect(codesFor(`${text}{}`)).toContain("MANIFEST_NOT_IJSON");
    expect(codesFor(text.replace('"appId"', '"appId":"dup","appId"'))).toContain("MANIFEST_NOT_IJSON");
    expect(codesFor(`// comment\n${text}`)).toContain("MANIFEST_NOT_IJSON");
  });
});
