import type { Manifest } from "../manifest/schema.js";
import type { SelectedSchedule } from "../manifest/schedule.js";
import { MEASUREMENT_ENGINE_VERSION, type EnvironmentFingerprint } from "../run/fingerprint.js";
import { RUN_SCHEMA_VERSION, type runSchemas } from "./run-schema.js";
import type { z } from "zod";

export { RUN_SCHEMA_VERSION };

export type ScoreInput = z.infer<(typeof runSchemas)["scoreInput"]>;
export type UnitRecord = z.infer<(typeof runSchemas)["unit"]>;

/**
 * Builds the canonical scoring subset — plan §11.2.
 *
 * Everything a later slice needs to derive from this unit without the manifest on disk:
 * identity and provenance, viewports, journey weights and tiers, budgets, applicability, the
 * actual ordered schedule for the selected mode, prepared-state digests, diagnostic mode, the
 * ordinal and the required count, and the environment fingerprint.
 *
 * **Deferred by design, documented in `docs/evidence.md`:** `rubricDefinitionHash`,
 * `scoreAlgorithmVersion`, the weight/curve/penalty/check tables, and per-assertion identity all
 * belong to `src/rubric/` and `src/score/` at S5; `measurements/` and the five D2 counters
 * belong to the S3 probes. None is stubbed here — a fabricated field would be
 * indistinguishable from a real one to whoever reads this unit next.
 */
export interface ScoreInputContext {
  readonly manifest: Manifest;
  readonly manifestHash: string;
  readonly schedule: SelectedSchedule;
  readonly label: string;
  readonly unitOrdinal: number;
  readonly diagnostic: boolean;
  readonly fixtureHash: string;
  /** `null` exactly when the selected mode excludes holdouts (§7.3a). */
  readonly holdoutHash: string | null;
  readonly observedDigest: string;
  readonly fingerprint: EnvironmentFingerprint;
}

export function buildScoreInput(context: ScoreInputContext): ScoreInput {
  const { manifest, schedule } = context;
  // Only the tiers the selected mode actually executes: with holdouts excluded, a holdout
  // journey is absent from the schedule and must be absent here too.
  const selectedTiers = new Set(schedule.samples.map((sample) => sample.tier));

  return {
    schemaVersion: RUN_SCHEMA_VERSION,
    measurementEngineVersion: MEASUREMENT_ENGINE_VERSION,
    appId: manifest.appId,
    rubric: { id: manifest.rubric.id, version: manifest.rubric.version },
    manifestHash: context.manifestHash,
    fixtureHash: context.fixtureHash,
    holdoutHash: context.holdoutHash,
    holdoutMode: schedule.holdoutMode,
    label: context.label,
    unitOrdinal: context.unitOrdinal,
    runUnits: { required: manifest.runUnits.required },
    diagnostic: context.diagnostic,
    viewports: manifest.environment.viewports.map((viewport) => ({
      name: viewport.name,
      width: viewport.width,
      height: viewport.height,
      dprMilli: viewport.dprMilli,
    })),
    journeys: manifest.journeys
      .filter((journey) => selectedTiers.has(journey.tier))
      .map((journey) => ({
        id: journey.id,
        tier: journey.tier,
        weightMilli: journey.weightMilli,
        viewports: [...journey.viewports],
      })),
    budgets: manifest.budgets.map((budget) => ({
      viewport: budget.viewport,
      metric: budget.metric,
      budget: budget.budget,
      toleranceMilli: budget.toleranceMilli,
    })),
    applicability: manifest.applicability.map((entry) => ({
      dimension: entry.dimension,
      applicable: entry.applicable,
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    })),
    auth: { mode: manifest.auth?.mode ?? "none", stateEffect: "none" },
    preparedState: {
      expectedDigest: manifest.target.preparedState.expectedDigest,
      observedDigest: context.observedDigest,
    },
    selectedSchedule: schedule.samples.map((sample) => ({
      journeyId: sample.journeyId,
      viewportName: sample.viewportName,
      tier: sample.tier,
      stateEffect: sample.stateEffect,
    })),
    // Copied into mutable shape for the schema's inferred type; the values are identical.
    environmentFingerprint: {
      ...context.fingerprint,
      viewports: context.fingerprint.viewports.map((viewport) => ({ ...viewport })),
    },
  };
}

export interface UnitContext {
  readonly label: string;
  readonly unitOrdinal: number;
  readonly diagnostic: boolean;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly samples: UnitRecord["samples"];
}

/**
 * The collection outcome. §11.2 also lists "gate observations"; gates are evaluated by `score`
 * at S4, so no verdict is written here — `run` collects and finalizes, and never judges (§6.1).
 */
export function buildUnitRecord(context: UnitContext): UnitRecord {
  return {
    schemaVersion: RUN_SCHEMA_VERSION,
    status: "finalized",
    label: context.label,
    unitOrdinal: context.unitOrdinal,
    diagnostic: context.diagnostic,
    startedAt: context.startedAt,
    finishedAt: context.finishedAt,
    samples: context.samples,
  };
}
