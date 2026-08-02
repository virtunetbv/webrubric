import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ValidationFailure, type ValidationCode } from "../src/manifest/errors.js";
import { loadManifestFromBytes } from "../src/manifest/load.js";
import { REPO_ROOT } from "./support/entrypoint.js";
import { VALID_ENV, mutate } from "./support/manifest.js";

/**
 * Regressions for the binding round-2 final review (Medium 1–2, Low 3–5), authorized as a
 * one-off correction exception. Each case here is one the reviewer executed against the round-2
 * candidate and observed being accepted.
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

/** Medium 1 — the response-idle relation must hold in auth as well as in journeys. */
describe("auth response-idle window", () => {
  const withAuthIdle = (idleMs: number, timeoutMs: number) =>
    mutate((m) => {
      m.auth.steps.push({ kind: "waitForResponseIdle", idleMs, timeoutMs });
    });

  it("rejects idleMs greater than timeoutMs in form auth", () => {
    expect(codesFor(withAuthIdle(5000, 1000))).toContain("RESPONSE_IDLE_WINDOW_INVALID");
  });

  it("accepts equality and an ordinary relation in form auth", () => {
    expect(() => load(withAuthIdle(1000, 1000))).not.toThrow();
    expect(() => load(withAuthIdle(500, 5000))).not.toThrow();
  });

  it("reports the auth finding without inventing a journey id", () => {
    expect(() => load(withAuthIdle(5000, 1000))).toThrow();
    try {
      load(withAuthIdle(5000, 1000));
    } catch (error) {
      const finding = (error as ValidationFailure).findings.find(
        (f) => f.code === "RESPONSE_IDLE_WINDOW_INVALID",
      );
      expect(finding?.journeyId).toBeUndefined();
    }
  });
});

/**
 * Medium 2 — `press.key` must admit exactly what pinned Playwright 1.62.1 can resolve.
 * The vocabulary is a static audited set in WebRubric source; these cases pin its behavior.
 */
describe("press.key against the pinned Playwright vocabulary", () => {
  const withKey = (key: string) =>
    mutate((m) => {
      m.journeys[1].steps.splice(1, 0, {
        kind: "press",
        locator: { strategy: "testId", testId: "search" },
        key,
      });
    });

  const ACCEPTED = [
    // Single printable ASCII, including space and the plus character itself.
    "a",
    "A",
    "1",
    "!",
    " ",
    "+",
    // Named keys and layout code names.
    "Enter",
    "Tab",
    "ArrowLeft",
    "F12",
    "KeyA",
    "Digit1",
    "NumpadEnter",
    // Ordinary unique chords, and Playwright's literal-plus chord form.
    "Control+A",
    "Shift+Tab",
    "Control+Shift+KeyA",
    "Control++",
  ];

  const REJECTED = [
    // The reviewer's exact reproductions.
    "NotARealKey",
    "Control+NotARealKey",
    "Control+Control+A",
    // Duplicate modifiers, including a terminal modifier repeated in the prefix.
    "Shift+Shift+A",
    "Control+Shift+Shift+A",
    "Control+Control",
    // Malformed and unsupported prefixes.
    "",
    "Control+",
    "Ctrl+A",
    "A+Control",
    // Platform-dependent smart modifier: a manifest must not mean different keys per host.
    "ControlOrMeta+A",
    // Control characters, including the layout's own newline and carriage-return aliases.
    `a${String.fromCharCode(10)}b`,
    String.fromCharCode(10),
    String.fromCharCode(13),
  ];

  it.each(ACCEPTED)("accepts %j", (key) => {
    expect(() => load(withKey(key))).not.toThrow();
  });

  it.each(REJECTED)("rejects %j", (key) => {
    expect(codesFor(withKey(key))).toContain("MANIFEST_SCHEMA_INVALID");
  });
});

/**
 * Closure Medium 1 — a located modifier code resolves to the same logical modifier, so using one
 * as the terminal token of a chord that already holds that modifier presses it twice. Every
 * located code carries `key` equal to its logical modifier in the pinned layout
 * (`ShiftLeft`/`ShiftRight` → `Shift`, and so on), and `Control`/`Shift`/`Alt`/`Meta` are
 * aliases of the *Left* descriptions.
 */
describe("alias-equivalent terminal modifier duplication", () => {
  const withKey = (key: string) =>
    mutate((m) => {
      m.journeys[1].steps.splice(1, 0, {
        kind: "press",
        locator: { strategy: "testId", testId: "search" },
        key,
      });
    });

  const DUPLICATES = [
    "Control+ControlLeft",
    "Control+ControlRight",
    "Shift+ShiftLeft",
    "Shift+ShiftRight",
    "Alt+AltLeft",
    "Alt+AltRight",
    "Meta+MetaLeft",
    "Meta+MetaRight",
  ];

  const NEARBY_POSITIVES = [
    // A located modifier pressed on its own is an ordinary key press.
    "ControlLeft",
    "ShiftRight",
    "AltLeft",
    "MetaRight",
    // A located terminal whose logical modifier is not already held is still distinct.
    "Control+ShiftLeft",
    "Shift+ControlRight",
    "Control+Shift+AltLeft",
    // Ordinary chords must keep working.
    "Control+A",
    "Control+Shift+KeyA",
  ];

  it.each(DUPLICATES)("rejects %j through the public loader", (key) => {
    expect(codesFor(withKey(key))).toContain("MANIFEST_SCHEMA_INVALID");
  });

  it.each(NEARBY_POSITIVES)("accepts %j through the public loader", (key) => {
    expect(() => load(withKey(key))).not.toThrow();
  });

  it("agrees between isSupportedKey and the loader for every case above", async () => {
    const { isSupportedKey } = await import("../src/manifest/keys.js");
    for (const key of DUPLICATES) {
      expect(isSupportedKey(key), key).toBe(false);
    }
    for (const key of NEARBY_POSITIVES) {
      expect(isSupportedKey(key), key).toBe(true);
    }
  });

  it("normalizes only the located modifier codes, leaving other located keys alone", async () => {
    const { isSupportedKey } = await import("../src/manifest/keys.js");
    // `NumpadEnter` is located but is not a modifier, so it is unaffected by normalization.
    expect(isSupportedKey("Control+NumpadEnter")).toBe(true);
    expect(isSupportedKey("NumpadEnter")).toBe(true);
  });
});

/**
 * The audit that ties the static vocabulary to its source. It reads the pinned bundle as text
 * and checks that representative tokens WebRubric accepts really are declared there — production
 * code never imports these internals.
 */
describe("key vocabulary audit against pinned playwright-core@1.62.1", () => {
  const bundle = readFileSync(
    join(REPO_ROOT, "node_modules", "playwright-core", "lib", "coreBundle.js"),
    "utf8",
  );

  it("is pinned to the version the audit was taken from", () => {
    const version = JSON.parse(
      readFileSync(join(REPO_ROOT, "node_modules", "playwright-core", "package.json"), "utf8"),
    ).version;
    expect(version).toBe("1.62.1");
  });

  it("finds every representative code name in the USKeyboardLayout table", () => {
    for (const code of ["Escape", "F12", "KeyA", "Digit1", "NumpadEnter", "ArrowLeft", "Space", "Tab"]) {
      expect(bundle.includes(`"${code}": {`), code).toBe(true);
    }
  });

  it("finds the modifier aliases the closure adds", () => {
    for (const alias of ["ShiftLeft", "ControlLeft", "AltLeft", "MetaLeft"]) {
      expect(bundle.includes(`["${alias}", [`), alias).toBe(true);
    }
  });

  it("confirms an unknown token is a runtime error in the pinned source", () => {
    expect(bundle).toContain('throw new NonRecoverableDOMError(`Unknown key: "${keyString}"`)');
  });

  it("does not declare the tokens WebRubric rejects", () => {
    expect(bundle.includes('"NotARealKey"')).toBe(false);
  });
});

/** Low 5 — the dead `USAGE` code must be gone from the fixed vocabulary. */
describe("validation vocabulary", () => {
  it("no longer declares USAGE", () => {
    const source = readFileSync(join(REPO_ROOT, "src", "manifest", "errors.ts"), "utf8");
    expect(source).not.toContain('"USAGE"');
  });
});
