import { z } from "zod";

/**
 * The run-evidence contract — `schema/run.v1.schema.json` is generated from these Zod schemas,
 * exactly as the manifest artifact is, and a drift gate keeps the two in step.
 *
 * **Scope at S2.** This version describes all four artifacts S2 writes: `unit.json`,
 * `score-input.json`, `index.json`, and `index.sha256`. Plan §11.2 also specifies a
 * `measurements/` tree and
 * requires all five D2 distinct counters on every sample; those are produced by the S3 probes,
 * so they are **deliberately absent here** rather than stubbed with defaulted zeros — §11.2 is
 * explicit that a defaulted zero is indistinguishable from a dropped field. `docs/evidence.md`
 * lists every deferred field and the slice that owns it.
 */

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const digestString = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const token = z.string().regex(/^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const isoInstant = z.iso.datetime();

export const RUN_SCHEMA_VERSION = "run.v1";
const schemaVersion = z.literal(RUN_SCHEMA_VERSION);

const viewport = z
  .object({
    name: token,
    width: z.int().positive(),
    height: z.int().positive(),
    dprMilli: z.int().positive(),
  })
  .strict();

const sampleIdentity = z
  .object({
    journeyId: token,
    viewportName: token,
    tier: z.enum(["gate", "scored", "holdout"]),
    stateEffect: z.enum(["none", "may-mutate"]),
  })
  .strict();

const fingerprint = z
  .object({
    measurementEngineVersion: z.int().positive(),
    containerImage: z.string().min(1),
    browserName: z.string().min(1),
    browserVersion: z.string().min(1),
    nodeVersion: z.string().min(1),
    playwrightVersion: z.string().min(1),
    locale: z.string().min(1),
    timezoneId: z.string().min(1),
    colorScheme: z.string().min(1),
    reducedMotion: z.string().min(1),
    forcedColors: z.string().min(1),
    serviceWorkers: z.literal("block"),
    fixedClock: z.string().nullable(),
    viewports: z.array(viewport).min(1),
    digest: sha256Hex,
  })
  .strict();

/**
 * The canonical scoring subset. `score` reads this and never the manifest, which is what makes
 * "score reads only the run units" true.
 */
export const scoreInputSchema = z
  .object({
    schemaVersion,
    measurementEngineVersion: z.int().positive(),
    appId: token,
    rubric: z.object({ id: token, version: z.string().min(1) }).strict(),
    manifestHash: sha256Hex,
    fixtureHash: sha256Hex,
    /** `null` exactly when `holdoutMode` is `"excluded"` (§7.3a sentinel). */
    holdoutHash: sha256Hex.nullable(),
    holdoutMode: z.enum(["included", "excluded"]),
    label: z.string().min(1).max(64),
    unitOrdinal: z.int().positive(),
    runUnits: z.object({ required: z.int().positive() }).strict(),
    diagnostic: z.boolean(),
    viewports: z.array(viewport).min(1),
    journeys: z
      .array(
        z
          .object({
            id: token,
            tier: z.enum(["gate", "scored", "holdout"]),
            weightMilli: z.int().positive(),
            viewports: z.array(token).min(1),
          })
          .strict(),
      )
      .min(1),
    budgets: z.array(
      z
        .object({
          viewport: token,
          metric: z.enum(["jsBytes", "cssBytes", "imageBytes", "totalBytes", "requestCount", "domNodeCount"]),
          budget: z.int().positive(),
          toleranceMilli: z.int().positive(),
        })
        .strict(),
    ),
    /** §11.2/§7.3a: at least one applicable dimension, enforced by the schema itself. */
    applicability: z
      .array(
        z
          .object({
            dimension: z.enum(["D1", "D2", "D3", "D4", "D5"]),
            applicable: z.boolean(),
            reason: z.string().min(1).optional(),
          })
          .strict(),
      )
      .length(5)
      .refine((entries) => entries.some((entry) => entry.applicable)),
    auth: z.object({ mode: z.enum(["none", "form", "storageState"]), stateEffect: z.literal("none") }).strict(),
    preparedState: z.object({ expectedDigest: digestString, observedDigest: digestString }).strict(),
    selectedSchedule: z.array(sampleIdentity),
    environmentFingerprint: fingerprint,
  })
  .strict();

/** Collection outcome. No gate verdict, no dimension, no score — those belong to S4/S5. */
export const unitSchema = z
  .object({
    schemaVersion,
    status: z.literal("finalized"),
    label: z.string().min(1).max(64),
    unitOrdinal: z.int().positive(),
    diagnostic: z.boolean(),
    startedAt: isoInstant,
    finishedAt: isoInstant,
    samples: z.array(sampleIdentity),
  })
  .strict();

export const indexSchema = z.array(
  z.object({ path: z.string().min(1), bytes: z.int().min(0), sha256: sha256Hex }).strict(),
);

/**
 * `index.sha256` — the whole file, not a field.
 *
 * Exactly 64 lowercase hex digits and one LF, and **no other byte**: no CRLF, no second line, no
 * leading or trailing space, no uppercase. The file's entire purpose is to be compared byte-for
 * byte against a recomputed digest, so any latitude here would make two different files both
 * "valid" while only one can match. `verifyUnit` validates the bytes with this same definition
 * rather than a parallel regular expression that could drift from the published contract.
 */
export const indexDigestFileSchema = z.string().regex(/^[0-9a-f]{64}\n$/);

export const runSchemas = {
  scoreInput: scoreInputSchema,
  unit: unitSchema,
  index: indexSchema,
  indexDigestFile: indexDigestFileSchema,
} as const;

export const RUN_SCHEMA_ID = "https://virtunet.example/webrubric/schema/run.v1.schema.json";

/** The published JSON Schema for the run unit, generated from the validators above. */
export function runJsonSchemas(): Record<string, unknown> {
  return {
    $id: RUN_SCHEMA_ID,
    title: "WebRubric run unit v1",
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $defs: {
      "score-input.json": z.toJSONSchema(scoreInputSchema, { target: "draft-2020-12", io: "input" }),
      "unit.json": z.toJSONSchema(unitSchema, { target: "draft-2020-12", io: "input" }),
      "index.json": z.toJSONSchema(indexSchema, { target: "draft-2020-12", io: "input" }),
      // Not a JSON document: this describes the file's exact contents as a single string, so a
      // consumer validating the complete unit has a definition for every artifact it will find.
      "index.sha256": z.toJSONSchema(indexDigestFileSchema, { target: "draft-2020-12", io: "input" }),
    },
  };
}
