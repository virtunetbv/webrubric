import type { Finding } from "./errors.js";
import type { Manifest } from "./schema.js";

/**
 * Manifest invariants — plan §7.2. Every invariant is local to each sample where the formula
 * needs it; a global "at least one observation" check is insufficient (s2-4).
 *
 * These are the cross-field and runtime rules the schema cannot express. Anything the schema
 * already rejects is *not* re-checked here: `load.ts` throws on schema failure before this runs,
 * so a duplicate check would be an unreachable second validator.
 */

const DIMENSIONS = ["D1", "D2", "D3", "D4", "D5"] as const;

interface SecretLookup {
  /** Injected so the check is testable without mutating the real environment. */
  readonly env: Readonly<Record<string, string | undefined>>;
}

export function checkInvariants(manifest: Manifest, lookup: SecretLookup): Finding[] {
  const findings: Finding[] = [];
  const applicable = new Set(
    manifest.applicability.filter((entry) => entry.applicable).map((entry) => entry.dimension),
  );
  const checkpointsMatter = applicable.has("D3") || applicable.has("D5");

  // --- applicability ------------------------------------------------------------------
  const declaredDimensions = new Set<string>();
  for (const entry of manifest.applicability) {
    if (declaredDimensions.has(entry.dimension)) {
      findings.push({ code: "APPLICABILITY_DUPLICATE_DIMENSION", dimension: entry.dimension });
    }
    declaredDimensions.add(entry.dimension);
    // `applicable: false` without a reason is a silent exclusion.
    if (!entry.applicable && (entry.reason === undefined || entry.reason.trim() === "")) {
      findings.push({ code: "APPLICABILITY_REASON_MISSING", dimension: entry.dimension });
    }
  }
  for (const dimension of DIMENSIONS) {
    if (!declaredDimensions.has(dimension)) {
      findings.push({ code: "APPLICABILITY_REASON_MISSING", dimension });
    }
  }
  // Guards the §8.6 aggregate denominator: with nothing applicable there is no score to give.
  if (applicable.size === 0) findings.push({ code: "APPLICABILITY_FLOOR" });

  // --- viewports ----------------------------------------------------------------------
  const seenViewports = new Set<string>();
  for (const viewport of manifest.environment.viewports) {
    if (seenViewports.has(viewport.name)) {
      findings.push({ code: "VIEWPORT_NAME_DUPLICATE", viewportName: viewport.name });
    }
    seenViewports.add(viewport.name);
  }

  // --- journeys -----------------------------------------------------------------------
  const seenJourneyIds = new Set<string>();
  let scoredJourneyCount = 0;
  for (const journey of manifest.journeys) {
    if (seenJourneyIds.has(journey.id)) findings.push({ code: "JOURNEY_ID_DUPLICATE", journeyId: journey.id });
    seenJourneyIds.add(journey.id);
    if (journey.tier === "scored") scoredJourneyCount += 1;

    const seenJourneyViewports = new Set<string>();
    for (const name of journey.viewports) {
      if (seenJourneyViewports.has(name)) {
        findings.push({ code: "VIEWPORT_NAME_DUPLICATE", journeyId: journey.id, viewportName: name });
      }
      seenJourneyViewports.add(name);
      if (!seenViewports.has(name)) {
        findings.push({ code: "JOURNEY_VIEWPORT_UNDECLARED", journeyId: journey.id, viewportName: name });
      }
    }

    // Per-sample formula domains, checked for every scored (j,v) rather than globally.
    if (journey.tier === "scored") {
      for (const viewportName of journey.viewports) {
        if (applicable.has("D1") && journey.assertions.length === 0) {
          findings.push({ code: "ASSERTIONS_REQUIRED_FOR_D1", journeyId: journey.id, viewportName });
        }
        if (applicable.has("D4") && !manifest.budgets.some((entry) => entry.viewport === viewportName)) {
          findings.push({ code: "BUDGET_REQUIRED_FOR_D4", journeyId: journey.id, viewportName });
        }
        if (checkpointsMatter && journey.checkpoints.length === 0) {
          findings.push({ code: "CHECKPOINTS_REQUIRED", journeyId: journey.id, viewportName });
        }
      }
    }

    // --- checkpoint identity ----------------------------------------------------------
    // A declared id is a promise that a named observation exists. Bind each one to exactly one
    // producing `snapshot`, so D3/D5 cannot appear to have a domain that nothing populates.
    const declaredCheckpoints = new Set<string>();
    for (const entry of journey.checkpoints) {
      if (declaredCheckpoints.has(entry.id)) {
        findings.push({ code: "CHECKPOINT_ID_DUPLICATE", journeyId: journey.id });
      }
      declaredCheckpoints.add(entry.id);
    }

    const producedAt = new Map<string, number>();
    journey.steps.forEach((step, index) => {
      if (step.kind !== "snapshot") return;
      if (!declaredCheckpoints.has(step.checkpointId)) {
        findings.push({ code: "SNAPSHOT_CHECKPOINT_UNDECLARED", journeyId: journey.id });
        return;
      }
      if (producedAt.has(step.checkpointId)) {
        findings.push({ code: "CHECKPOINT_PRODUCED_TWICE", journeyId: journey.id });
        return;
      }
      producedAt.set(step.checkpointId, index);
    });
    for (const id of declaredCheckpoints) {
      if (!producedAt.has(id)) findings.push({ code: "CHECKPOINT_NOT_PRODUCED", journeyId: journey.id });
    }

    // The journey's final state is mandatory evidence, so when a formula consumes checkpoints it
    // must carry a stable identity: the last step is a `snapshot`.
    const lastStep = journey.steps.at(-1);
    const finalCheckpointId =
      lastStep !== undefined && lastStep.kind === "snapshot" ? lastStep.checkpointId : null;
    if (journey.tier === "scored" && checkpointsMatter && finalCheckpointId === null) {
      findings.push({ code: "FINAL_SNAPSHOT_REQUIRED", journeyId: journey.id });
    }

    // `dataIntegrity` compares a captured earlier value with the final state, so its source must
    // be produced and must not be the final snapshot — comparing the final state with itself is
    // vacuous.
    for (const entry of journey.assertions) {
      if (entry.kind !== "dataIntegrity") continue;
      const producedIndex = producedAt.get(entry.checkpointId);
      if (producedIndex === undefined) {
        findings.push({ code: "SNAPSHOT_CHECKPOINT_UNDECLARED", journeyId: journey.id });
        continue;
      }
      if (entry.checkpointId === finalCheckpointId) {
        findings.push({ code: "DATA_INTEGRITY_SOURCE_INVALID", journeyId: journey.id });
      }
    }

    // --- response-idle window ---------------------------------------------------------
    for (const step of journey.steps) {
      if (step.kind === "waitForResponseIdle" && step.idleMs > step.timeoutMs) {
        findings.push({ code: "RESPONSE_IDLE_WINDOW_INVALID", journeyId: journey.id });
      }
    }
  }
  if (scoredJourneyCount === 0) findings.push({ code: "NO_SCORED_JOURNEY" });

  // --- prepared-state pointers ----------------------------------------------------------
  // The projection is the object over the sorted pointer list, so the list must be a canonical
  // set: duplicates would double-count a field and an unsorted list is not canonical (§7.1).
  const pointers = manifest.target.preparedState.probe.pointers;
  const canonicalPointers = [...new Set(pointers)].sort((a, b) =>
    Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")),
  );
  if (pointers.length !== canonicalPointers.length || pointers.some((p, i) => p !== canonicalPointers[i])) {
    findings.push({ code: "POINTERS_NOT_CANONICAL" });
  }

  // --- budgets ------------------------------------------------------------------------
  // Nested maps rather than a delimiter-joined key: no separator byte to choose, so no
  // possibility of a collision or of a control byte reaching the source.
  const budgetMetrics = new Map<string, Set<string>>();
  for (const entry of manifest.budgets) {
    let metrics = budgetMetrics.get(entry.viewport);
    if (metrics === undefined) {
      metrics = new Set<string>();
      budgetMetrics.set(entry.viewport, metrics);
    }
    if (metrics.has(entry.metric)) {
      findings.push({ code: "BUDGET_DUPLICATE", viewportName: entry.viewport });
    }
    metrics.add(entry.metric);
    if (!seenViewports.has(entry.viewport)) {
      findings.push({ code: "BUDGET_VIEWPORT_UNDECLARED", viewportName: entry.viewport });
    }
  }

  // --- auth secrets ---------------------------------------------------------------------
  if (manifest.auth !== undefined && manifest.auth.mode !== "none") {
    const auth = manifest.auth;

    // The same impossible-wait relation as in journeys. Auth steps belong to no journey, so the
    // finding carries no journey id rather than an invented one.
    if (auth.mode === "form") {
      for (const step of auth.steps) {
        if (step.kind === "waitForResponseIdle" && step.idleMs > step.timeoutMs) {
          findings.push({ code: "RESPONSE_IDLE_WINDOW_INVALID" });
        }
      }
    }
    const declared = new Set<string>();
    for (const ref of auth.secretRefs) {
      if (declared.has(ref.envVar)) findings.push({ code: "SECRET_DECLARATION_DUPLICATE" });
      declared.add(ref.envVar);
    }

    // Which declarations the mode actually consumes. `form` consumes through its input operands;
    // `storageState` consumes the one variable carrying the stored state. A declaration nothing
    // consumes is a latent credential reference, and a reference nothing declares cannot be
    // resolved — both are errors.
    const consumed = new Set<string>();
    if (auth.mode === "form") {
      for (const step of auth.steps) {
        if (step.kind === "fill" || step.kind === "select") consumed.add(step.value.envVar);
      }
    } else {
      consumed.add(auth.storageStateEnvVar);
    }
    for (const envVar of consumed) {
      if (!declared.has(envVar)) findings.push({ code: "AUTH_SECRET_UNDECLARED" });
    }
    for (const envVar of declared) {
      if (!consumed.has(envVar)) findings.push({ code: "AUTH_SECRET_UNUSED" });
    }

    // Every declared secret must exist as an own string property, be non-empty, and be
    // ≥ 8 characters: exact-match scrubbing a shorter value would corrupt unrelated output and
    // give false confidence. The own-property and string checks matter — `env["__proto__"]` is
    // an inherited object whose `length` is `undefined`, which silently passed both tests.
    for (const envVar of declared) {
      const present = Object.prototype.hasOwnProperty.call(lookup.env, envVar);
      const value = present ? lookup.env[envVar] : undefined;
      if (!present || typeof value !== "string" || value === "") {
        findings.push({ code: "SECRET_ABSENT" });
      } else if (value.length < 8) {
        findings.push({ code: "SECRET_TOO_SHORT" });
      }
    }
  }

  return findings;
}
