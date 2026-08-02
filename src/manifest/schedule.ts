import type { Finding } from "./errors.js";
import type { Manifest } from "./schema.js";

/**
 * Selected-schedule expansion — plan §7.1. One implementation, used by `validate` and by `run`'s
 * preflight, so there is a single schedule-expansion algorithm rather than a validation
 * algorithm plus a runtime approximation of it (s5-1).
 */

export type HoldoutMode = "excluded" | "included";

export interface Sample {
  readonly journeyId: string;
  readonly tier: "gate" | "scored" | "holdout";
  readonly viewportName: string;
  readonly stateEffect: "none" | "may-mutate";
}

export interface SelectedSchedule {
  readonly holdoutMode: HoldoutMode;
  readonly samples: readonly Sample[];
}

export const holdoutModeFor = (includeHoldout: boolean): HoldoutMode =>
  includeHoldout ? "included" : "excluded";

/**
 * Expands the complete ordered schedule for the selected mode. With `holdoutMode: "excluded"`,
 * holdout journeys are absent from the schedule entirely and are never executed.
 *
 * Order: every `stateEffect: "none"` sample in expansion order — (journey declaration order,
 * `environment.viewports` declaration order) — then the single `may-mutate` sample, if one
 * exists, last. Auth is not a schedule entry; it runs inside each sample.
 */
export function expandSchedule(manifest: Manifest, holdoutMode: HoldoutMode): SelectedSchedule {
  const viewportOrder = manifest.environment.viewports.map((viewport) => viewport.name);
  const stable: Sample[] = [];
  const mutating: Sample[] = [];

  for (const journey of manifest.journeys) {
    if (journey.tier === "holdout" && holdoutMode === "excluded") continue;
    for (const viewportName of viewportOrder) {
      if (!journey.viewports.includes(viewportName)) continue;
      const sample: Sample = {
        journeyId: journey.id,
        tier: journey.tier,
        viewportName,
        stateEffect: journey.stateEffect,
      };
      (journey.stateEffect === "may-mutate" ? mutating : stable).push(sample);
    }
  }

  return { holdoutMode, samples: [...stable, ...mutating] };
}

/**
 * The one-mutating-sample rule. Expansion is per viewport, so a `may-mutate` journey selected
 * for two viewports yields two such samples and is rejected — and this holds for a holdout
 * mutator, and for a public mutator plus a holdout mutator together, exactly as it does for two
 * public mutators (§7.1, s4-1).
 */
export function checkScheduleInvariants(schedule: SelectedSchedule): Finding[] {
  const mutators = schedule.samples.filter((sample) => sample.stateEffect === "may-mutate");
  if (mutators.length <= 1) return [];
  return mutators.map((sample) => ({
    code: "SCHEDULE_MULTIPLE_MUTATORS" as const,
    journeyId: sample.journeyId,
    viewportName: sample.viewportName,
  }));
}

/** Operator-authored identifiers only — no manifest content beyond ids the operator wrote. */
export function formatSchedule(schedule: SelectedSchedule): string {
  const lines = [`holdoutMode ${schedule.holdoutMode}`];
  schedule.samples.forEach((sample, index) => {
    lines.push(
      `${index + 1} ${sample.tier} ${sample.journeyId} ${sample.viewportName} ${sample.stateEffect}`,
    );
  });
  return lines.join("\n");
}
