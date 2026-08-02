import { IJsonError, parseIJson, type IJsonValue } from "../hash/ijson.js";
import { jcsSha256Hex } from "../hash/jcs.js";
import { RunError } from "./errors.js";
import { directedGet } from "./fetch-boundary.js";

/**
 * Prepared-state observation — plan §7.1 and §11.1.
 *
 * A read-only GET, parsed with the strict I-JSON tokenizer rather than `JSON.parse`. Each RFC
 * 6901 pointer is resolved and must land inside the probe value domain. The projection is the
 * object `{ "<pointer>": <value>, … }` over the sorted pointer list, and the digest is
 * `"sha256:" + hex(SHA-256(JCS(projection)))`.
 *
 * **The raw response and the projection stay in memory** and are discarded when this function
 * returns. Only the digest leaves. That is what makes pointing the probe at an arbitrary
 * application endpoint safe: no app-derived value reaches disk or output.
 */

export interface ProbeDeclaration {
  readonly path: string;
  readonly pointers: readonly string[];
}

export interface ObserveOptions {
  readonly timeoutMs: number;
}

/** RFC 6901: `~1` is `/` and `~0` is `~`, in that order. */
function decodeToken(token: string): string {
  return token.split("~1").join("/").split("~0").join("~");
}

function resolvePointer(document: IJsonValue, pointer: string): IJsonValue {
  if (pointer === "") return document;
  if (!pointer.startsWith("/")) throw new RunError("PROBE_POINTER_UNRESOLVED");
  let current: IJsonValue = document;
  for (const raw of pointer.slice(1).split("/")) {
    const token = decodeToken(raw);
    if (Array.isArray(current)) {
      // Array indices are decimal without leading zeros; anything else is unresolvable.
      if (!/^(?:0|[1-9][0-9]*)$/.test(token)) throw new RunError("PROBE_POINTER_UNRESOLVED");
      const index = Number(token);
      if (index >= current.length) throw new RunError("PROBE_POINTER_UNRESOLVED");
      current = current[index] as IJsonValue;
      continue;
    }
    if (typeof current === "object" && current !== null) {
      if (!Object.prototype.hasOwnProperty.call(current, token)) {
        throw new RunError("PROBE_POINTER_UNRESOLVED");
      }
      current = (current as { [key: string]: IJsonValue })[token] as IJsonValue;
      continue;
    }
    throw new RunError("PROBE_POINTER_UNRESOLVED");
  }
  return current;
}

const isScalar = (value: IJsonValue): boolean =>
  value === null ||
  typeof value === "boolean" ||
  typeof value === "string" ||
  (typeof value === "number" && Number.isSafeInteger(value));

/**
 * §11.1's probe value domain: `null`, a boolean, an I-JSON string, a safe integer, or an array
 * of those. A fractional number, a number outside the safe range, a nested object, and an
 * array of arrays are all rejected before JCS. Fractional and unsafe numbers are already
 * refused by the tokenizer; this is the second half of the domain, over shape.
 */
function assertInDomain(value: IJsonValue): void {
  if (isScalar(value)) return;
  if (Array.isArray(value) && value.every(isScalar)) return;
  throw new RunError("PROBE_VALUE_DOMAIN");
}

/** Byte-wise ascending, so the projection is a function of the pointer set, not of its order. */
const sortPointers = (pointers: readonly string[]): string[] =>
  [...pointers].sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));

export async function observeState(
  baseUrl: URL,
  probe: ProbeDeclaration,
  options: ObserveOptions,
): Promise<string> {
  const response = await directedGet(baseUrl, probe.path, {
    timeoutMs: options.timeoutMs,
    unreachableCode: "PROBE_UNREACHABLE",
  });
  if (response.status < 200 || response.status >= 300) throw new RunError("PROBE_UNREACHABLE");

  // Exact bytes go straight to the strict parser: it decodes with a fatal UTF-8 decoder and
  // rejects a BOM rather than stripping it (§11.1). Re-encoding decoded text here would have
  // laundered both defects into a valid-looking document.
  const body = await response.bytes();
  let document: IJsonValue;
  try {
    document = parseIJson(body);
  } catch (error) {
    // The tokenizer's own code is not forwarded either; it can name a construct but the
    // boundary vocabulary is fixed.
    if (error instanceof IJsonError) throw new RunError("PROBE_UNPARSEABLE");
    throw new RunError("PROBE_UNPARSEABLE");
  }

  const projection: { [pointer: string]: IJsonValue } = {};
  for (const pointer of sortPointers(probe.pointers)) {
    const value = resolvePointer(document, pointer);
    assertInDomain(value);
    projection[pointer] = value;
  }

  return `sha256:${jcsSha256Hex(projection)}`;
}
