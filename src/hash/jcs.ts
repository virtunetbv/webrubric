import { createHash } from "node:crypto";
import type { IJsonValue } from "./ijson.js";

/**
 * RFC 8785 (JCS) canonicalization — plan §11.1.
 *
 * The input domain is the one `parseIJson` enforces: strings, booleans, null, arrays, objects,
 * and safe integers. Anything else is a programming error here, not a data error, and throws.
 */

export class JcsError extends Error {
  constructor(code: "NON_CANONICAL_VALUE") {
    super(code);
    this.name = "JcsError";
  }
}

/** RFC 8785 §3.2.2.2: two-character escapes where defined, \u00xx for the other controls. */
function serializeString(value: string): string {
  let out = '"';
  for (const ch of value) {
    switch (ch) {
      case '"':
        out += '\\"';
        break;
      case "\\":
        out += "\\\\";
        break;
      case "\b":
        out += "\\b";
        break;
      case "\f":
        out += "\\f";
        break;
      case "\n":
        out += "\\n";
        break;
      case "\r":
        out += "\\r";
        break;
      case "\t":
        out += "\\t";
        break;
      default:
        if (ch < " ") {
          out += `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
        } else {
          out += ch;
        }
    }
  }
  return `${out}"`;
}

export function canonicalize(value: IJsonValue): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return serializeString(value);
  if (typeof value === "number") {
    // The domain is integers only, so ECMAScript number-to-string is already the canonical form.
    if (!Number.isSafeInteger(value)) throw new JcsError("NON_CANONICAL_VALUE");
    return String(value === 0 ? 0 : value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (typeof value === "object") {
    // RFC 8785 sorts members by UTF-16 code unit, which is exactly the default string sort.
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${serializeString(key)}:${canonicalize(value[key] as IJsonValue)}`).join(",")}}`;
  }
  throw new JcsError("NON_CANONICAL_VALUE");
}

export function jcsBytes(value: IJsonValue): Uint8Array {
  return new TextEncoder().encode(canonicalize(value));
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** `SHA-256(JCS(value))`, the shape every canonical hash in the plan is built from. */
export function jcsSha256Hex(value: IJsonValue): string {
  return sha256Hex(jcsBytes(value));
}
