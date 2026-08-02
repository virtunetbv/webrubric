import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, parse } from "node:path";
import { jcsSha256Hex } from "../hash/jcs.js";
import type { Manifest } from "../manifest/schema.js";

/**
 * The environment fingerprint — plan §10 row 13, §11.2, §12.1.
 *
 * Everything here is manifest-declared or vendor-reported: the pinned container image, the
 * browser build, the actual Node and Playwright versions that collected the unit, and the
 * runtime controls WebRubric applies to every context.
 *
 * Later-slice tool identities are **deferred, not omitted by oversight**: the axe-core version
 * belongs to the S3 accessibility probe and is added when that probe exists. Recording a
 * placeholder for it now would be indistinguishable from a real value. No target
 * location, no host, no operator path. Two units are comparable only if these match, so the
 * fingerprint is recorded per unit and compared later.
 */

/** Bumped whenever evidence semantics in `src/run/` change (§11.1). */
export const MEASUREMENT_ENGINE_VERSION = 1;

export interface BrowserIdentity {
  readonly name: string;
  readonly version: string;
}

export interface EnvironmentFingerprint {
  readonly measurementEngineVersion: number;
  readonly containerImage: string;
  readonly browserName: string;
  readonly browserVersion: string;
  /** The Node runtime that collected this unit, e.g. `24.18.1`. */
  readonly nodeVersion: string;
  /** The `playwright` package version actually resolved, not the declared image tag. */
  readonly playwrightVersion: string;
  readonly locale: string;
  readonly timezoneId: string;
  readonly colorScheme: string;
  readonly reducedMotion: string;
  readonly forcedColors: string;
  /** Not optional: §12.1 makes blocking service workers mandatory in the scored lane. */
  readonly serviceWorkers: "block";
  readonly fixedClock: string | null;
  readonly viewports: readonly {
    readonly name: string;
    readonly width: number;
    readonly height: number;
    readonly dprMilli: number;
  }[];
  /** `SHA-256(JCS(fingerprint without this field))`, so equality is one comparison. */
  readonly digest: string;
}

/**
 * The `playwright` version actually resolved into this installation — the same source `doctor`
 * asserts against the image, read from the installation rather than from configuration.
 */
export function resolvedPlaywrightVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    let directory = dirname(require.resolve("playwright"));
    const { root } = parse(directory);
    for (;;) {
      let manifest: unknown;
      try {
        manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
      } catch {
        manifest = undefined;
      }
      const named = manifest as { name?: unknown; version?: unknown } | undefined;
      if (named?.name === "playwright" && typeof named.version === "string") return named.version;
      if (directory === root) return "unresolved";
      directory = dirname(directory);
    }
  } catch {
    return "unresolved";
  }
}

export function environmentFingerprint(
  manifest: Manifest,
  browser: BrowserIdentity,
): EnvironmentFingerprint {
  const body = {
    measurementEngineVersion: MEASUREMENT_ENGINE_VERSION,
    containerImage: manifest.environment.containerImage,
    browserName: browser.name,
    browserVersion: browser.version,
    // Two units collected under different Node or Playwright runtimes must not share a
    // fingerprint: §10 rows 7–8 refuse comparison across engine versions, and the declared image
    // tag alone cannot distinguish them.
    nodeVersion: process.versions.node,
    playwrightVersion: resolvedPlaywrightVersion(),
    locale: manifest.environment.locale,
    timezoneId: manifest.environment.timezoneId,
    colorScheme: manifest.environment.colorScheme,
    reducedMotion: manifest.environment.reducedMotion,
    forcedColors: manifest.environment.forcedColors,
    serviceWorkers: "block" as const,
    fixedClock: manifest.environment.fixedClock,
    viewports: manifest.environment.viewports.map((viewport) => ({
      name: viewport.name,
      width: viewport.width,
      height: viewport.height,
      dprMilli: viewport.dprMilli,
    })),
  };
  return { ...body, digest: jcsSha256Hex(body as never) };
}
