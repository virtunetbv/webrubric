import { describe, expect, it } from "vitest";
import { RunError } from "../src/run/errors.js";
import { decodeStorageState } from "../src/run/storage-state.js";

/**
 * Finding 1. `storageState` is a complete auth mode in the S1 contract, but `run` handled only
 * `form` — so a valid storage-state manifest collected and **finalized** a unit from contexts
 * that were never authenticated. Decoding is the fail-closed half of the fix: anything that is
 * not a usable storage state must be `AUTH_FAILED` at exit 4, never a silently anonymous context.
 */

function codeFor(raw: string | undefined): string {
  try {
    decodeStorageState(raw);
  } catch (error) {
    if (error instanceof RunError) return error.code;
    throw error;
  }
  throw new Error("expected a RunError");
}

const VALID = JSON.stringify({
  cookies: [{ name: "wr_session", value: "token", domain: "127.0.0.1", path: "/" }],
  origins: [],
});

describe("decoding a declared storage state", () => {
  it("accepts a well-formed value and returns both collections", () => {
    const state = decodeStorageState(VALID);
    expect(state.cookies).toHaveLength(1);
    expect(state.origins).toEqual([]);
  });

  it("accepts empty collections, which is a real signed-out-but-valid state", () => {
    expect(decodeStorageState('{"cookies":[],"origins":[]}').cookies).toEqual([]);
  });

  it.each([
    ["absent", undefined],
    ["empty", ""],
    ["not JSON at all", "not-a-storage-state"],
    ["JSON but not an object", "[]"],
    ["a bare string", '"cookies"'],
    ["missing cookies", '{"origins":[]}'],
    ["missing origins", '{"cookies":[]}'],
    ["cookies not an array", '{"cookies":{},"origins":[]}'],
    ["origins not an array", '{"cookies":[],"origins":{}}'],
    ["a non-object cookie", '{"cookies":["session"],"origins":[]}'],
    ["a null cookie", '{"cookies":[null],"origins":[]}'],
    ["a non-object origin", '{"cookies":[],"origins":[1]}'],
    // The strict I-JSON domain, the same one that guards hashed input.
    ["a duplicate member", '{"cookies":[],"cookies":[],"origins":[]}'],
    ["trailing content", '{"cookies":[],"origins":[]}{}'],
    ["a trailing comma", '{"cookies":[],"origins":[],}'],
  ])("fails closed on %s", (_label, raw) => {
    expect(codeFor(raw as string | undefined)).toBe("AUTH_FAILED");
  });

  it("forwards no fragment of the value, no parser detail, and no cause", () => {
    const secretish = '{"cookies":[{"value":"correct-horse-battery-staple"}]}';
    let error: RunError | undefined;
    try {
      decodeStorageState(secretish);
    } catch (thrown) {
      error = thrown as RunError;
    }
    const rendered = `${error?.message} ${JSON.stringify(error)} ${String(error?.cause)}`;
    expect(rendered).not.toContain("correct-horse-battery-staple");
    expect(rendered).not.toContain("cookies");
    expect(error?.cause).toBeUndefined();
    expect(error?.message).toBe("AUTH_FAILED");
  });
});
