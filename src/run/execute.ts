import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileTreeHash } from "../hash/file-tree.js";
import { buildScoreInput, buildUnitRecord } from "../evidence/score-input.js";
import { createScrubber, scrubValue } from "../evidence/scrub.js";
import { finalizeUnit, UnitWriteError, type FinalizeOptions, type UnitArtifacts } from "../evidence/unit-writer.js";
import type { LoadedManifest } from "../manifest/load.js";
import { RunError } from "./errors.js";
import { lifecyclePhase, waitForGate } from "./lifecycle.js";
import type { HoldoutMode } from "../manifest/schedule.js";

/**
 * `run`'s collection-and-finalization stage — plan §11.2, §14, §14.1, §19.
 *
 * Everything written passes through the one serialization choke point below, where declared
 * secrets are scrubbed. Nothing app-derived reaches it in the first place: the driver returns
 * digests and manifest-owned identifiers only.
 *
 * Cancellation: a signal before the atomic commit tears down and finalizes nothing; a signal
 * after it leaves the committed unit complete and scoreable. `committed` is what distinguishes
 * the two, and it flips exactly once, at the rename.
 */

export interface ExecuteOptions {
  readonly loaded: LoadedManifest;
  readonly manifestPath: string;
  readonly baseUrl: URL;
  readonly label: string;
  readonly outDir: string;
  readonly unitOrdinal: number;
  readonly diagnostic: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cancelled: () => boolean;
  /** Flipped once the rename has happened, so a later signal must not delete the unit. */
  readonly onCommitted: () => void;
}

/**
 * `fixtureHash` and `holdoutHash` for the selected mode — plan §11.1.
 *
 * `fixtureHash` is the benchmark root excluding `holdout/`; the manifest file sits inside it,
 * deliberately double-covering §10 row 2. `holdoutHash` is the holdout subtree when the mode is
 * `"included"` and the explicit `null` sentinel when it is `"excluded"` — an **empty but
 * present** `holdout/` still yields a real hash over zero files, which is never conflated with
 * `null`.
 *
 * "Included but absent" is not a state the contract admits: the selected schedule executes
 * holdout samples whose provenance would have nothing to cover. That fails closed with a fixed
 * code rather than a fabricated hash or a silently missing one.
 */
export function resolveTreeHashes(
  benchmarkRoot: string,
  holdoutMode: HoldoutMode,
): { fixtureHash: string; holdoutHash: string | null } {
  const fixtureHash = fileTreeHash(benchmarkRoot, { exclude: ["holdout"] });
  if (holdoutMode === "excluded") return { fixtureHash, holdoutHash: null };

  const holdoutRoot = join(benchmarkRoot, "holdout");
  try {
    if (!lstatSync(holdoutRoot).isDirectory()) throw new RunError("HOLDOUT_TREE_MISSING");
  } catch (error) {
    // A missing tree and a non-directory are the same contract failure; neither forwards a path.
    throw error instanceof RunError ? error : new RunError("HOLDOUT_TREE_MISSING");
  }
  return { fixtureHash, holdoutHash: fileTreeHash(holdoutRoot) };
}

/**
 * Finalization as seen from the collection boundary. A write failure — a pre-existing
 * destination above all — is a measurement failure at exit 4, not an internal error, and the
 * translation forwards no path, message, or cause.
 */
export async function finalizeUnitAtBoundary(
  destination: string,
  artifacts: UnitArtifacts,
  options: FinalizeOptions = {},
): Promise<void> {
  try {
    await finalizeUnit(destination, artifacts, options);
  } catch (error) {
    if (error instanceof RunError) throw error;
    if (error instanceof UnitWriteError) throw new RunError("UNIT_WRITE_FAILED");
    throw new RunError("UNIT_WRITE_FAILED");
  }
}

export async function executeRun(options: ExecuteOptions): Promise<void> {
  const { loaded, baseUrl } = options;
  const manifest = loaded.manifest;

  // Declared secret values are read once, used only inside the browser context, and never
  // returned, logged, or persisted. They seed the scrubber as the §14.1 backstop.
  const declared =
    manifest.auth !== undefined && manifest.auth.mode !== "none" ? manifest.auth.secretRefs : [];
  const secrets: string[] = [];
  const values = new Map<string, string>();
  for (const ref of declared) {
    const value = Object.prototype.hasOwnProperty.call(options.env, ref.envVar)
      ? options.env[ref.envVar]
      : undefined;
    if (typeof value === "string" && value !== "") {
      values.set(ref.envVar, value);
      secrets.push(value);
    }
  }
  const scrub = createScrubber(secrets);

  const startedAt = new Date().toISOString();
  // Dynamic import: `doctor`, `validate`, and `probe` must never load a browser module, and
  // `run` must not load one until its preflight has passed.
  const { collectRunUnit } = await import("./driver.js");
  const collected = await collectRunUnit({
    manifest,
    schedule: loaded.schedule,
    baseUrl,
    secretValue: (envVar) => values.get(envVar) ?? "",
    cancelled: options.cancelled,
  });
  const finishedAt = new Date().toISOString();

  // The benchmark root is the manifest's own directory.
  const { fixtureHash, holdoutHash } = resolveTreeHashes(
    dirname(options.manifestPath),
    loaded.schedule.holdoutMode,
  );

  const scoreInput = buildScoreInput({
    manifest,
    manifestHash: loaded.manifestHash,
    schedule: loaded.schedule,
    label: options.label,
    unitOrdinal: options.unitOrdinal,
    diagnostic: options.diagnostic,
    fixtureHash,
    holdoutHash,
    observedDigest: collected.observedDigest,
    fingerprint: collected.fingerprint,
  });

  const unit = buildUnitRecord({
    label: options.label,
    unitOrdinal: options.unitOrdinal,
    diagnostic: options.diagnostic,
    startedAt,
    finishedAt,
    samples: collected.samples.map((sample) => ({
      journeyId: sample.journeyId,
      viewportName: sample.viewportName,
      tier: sample.tier,
      stateEffect: sample.stateEffect,
    })),
  });

  // The one serialization choke point: every artifact is scrubbed here, once, before bytes exist.
  const serialize = (value: unknown): string => `${JSON.stringify(scrubValue(value, scrub), null, 2)}\n`;

  if (options.cancelled()) throw new RunError("CANCELLED");

  await finalizeUnitAtBoundary(
    options.outDir,
    { "unit.json": serialize(unit), "score-input.json": serialize(scoreInput) },
    {
      beforeCommit: () => {
        // The last cancellation check before the commit becomes irreversible.
        if (options.cancelled()) throw new RunError("CANCELLED");
      },
    },
  );
  options.onCommitted();
  // The commit has happened: from here a signal must leave the unit complete (§14.1).
  lifecyclePhase("COMMITTED");
  await waitForGate("WEBRUBRIC_TEST_POSTCOMMIT_GATE", options.env);
}
