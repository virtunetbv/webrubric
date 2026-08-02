import { parseIJson, IJsonError, type IJsonValue } from "../hash/ijson.js";
import { RunError } from "./errors.js";

/**
 * `storageState` authentication — plan §7.1, §12.1, §14.1.
 *
 * The manifest names an environment variable; the **value** arrives at runtime from the
 * operator's own mechanism and is a serialized Playwright storage state. It is decoded strictly,
 * validated against the shape Playwright documents, applied to **every** fresh sample context,
 * and then discarded. It is never persisted, echoed, or logged: like any declared secret it is
 * scrubbed at the one output choke point, and nothing here returns it to a caller that writes.
 *
 * Decoding is fail-closed. An absent variable, an empty value, a value that is not strict I-JSON,
 * or a value whose shape Playwright cannot consume is a fixed `AUTH_FAILED` at exit 4 — never a
 * silently unauthenticated context, which is the defect this closes.
 */

/** The subset of Playwright's `storageState` this contract admits, validated structurally. */
export interface StorageState {
  readonly cookies: readonly Record<string, unknown>[];
  readonly origins: readonly Record<string, unknown>[];
}

const isPlainObject = (value: IJsonValue): value is { [key: string]: IJsonValue } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Strictly decodes a declared storage-state value.
 *
 * The strict I-JSON parser is reused deliberately: the same fatal-UTF-8, duplicate-member,
 * trailing-content domain that guards hashed input guards this. No error detail, and no fragment
 * of the value, ever leaves this function.
 */
export function decodeStorageState(raw: string | undefined): StorageState {
  if (raw === undefined || raw === "") throw new RunError("AUTH_FAILED");

  let parsed: IJsonValue;
  try {
    parsed = parseIJson(new TextEncoder().encode(raw));
  } catch (error) {
    // Neither the parser's code nor any byte of the value is forwarded.
    if (error instanceof IJsonError) throw new RunError("AUTH_FAILED");
    throw new RunError("AUTH_FAILED");
  }

  if (!isPlainObject(parsed)) throw new RunError("AUTH_FAILED");
  const cookies = parsed["cookies"];
  const origins = parsed["origins"];
  if (!Array.isArray(cookies) || !Array.isArray(origins)) throw new RunError("AUTH_FAILED");
  if (!cookies.every(isPlainObject) || !origins.every(isPlainObject)) throw new RunError("AUTH_FAILED");

  return {
    cookies: cookies as Record<string, unknown>[],
    origins: origins as Record<string, unknown>[],
  };
}
