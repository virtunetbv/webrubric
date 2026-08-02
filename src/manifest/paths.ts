import type { Finding } from "./errors.js";
import type { Manifest } from "./schema.js";
import { resolveSameOrigin } from "./url.js";

/**
 * The post-resolution half of the §7.1a boundary.
 *
 * The lexical grammar is enforced by the schema at `validate` time and is independent of runtime
 * location. This half needs a `--base-url`, so it runs in `run`'s preflight: every path-bearing
 * operand in the manifest is resolved against the base and its origin asserted equal, before any
 * later-slice path. Both halves are required — the grammar catches what the URL parser would
 * silently normalize, and this catches anything the grammar missed.
 *
 * Failures report one fixed code with no host and no path value (§14.1).
 */

/** Every path-bearing operand in the manifest, in a stable order. */
export function collectBoundedPaths(manifest: Manifest): string[] {
  const paths: string[] = [manifest.target.readinessPath, manifest.target.preparedState.probe.path];

  if (manifest.auth !== undefined && manifest.auth.mode === "form") {
    for (const step of manifest.auth.steps) {
      if (step.kind === "goto" || step.kind === "waitForUrl") paths.push(step.path);
    }
  }

  for (const journey of manifest.journeys) {
    for (const step of journey.steps) {
      if (step.kind === "goto" || step.kind === "waitForUrl") paths.push(step.path);
    }
    for (const assertion of journey.assertions) {
      // Both assertion kinds that name a path: the URL match and the request selector of
      // `httpStatusIn`. Every path-bearing operand crosses the boundary (§7.1a).
      if (assertion.kind === "urlMatches" || assertion.kind === "httpStatusIn") paths.push(assertion.path);
    }
  }

  return paths;
}

export function checkSameOrigin(manifest: Manifest, baseUrl: URL): Finding[] {
  for (const path of collectBoundedPaths(manifest)) {
    if (resolveSameOrigin(baseUrl, path) === null) {
      // One finding, no value: which path it was is not disclosed.
      return [{ code: "PATH_NOT_SAME_ORIGIN" }];
    }
  }
  return [];
}
