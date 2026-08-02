/**
 * Strict I-JSON (RFC 7493) tokenizer — plan §11.1.
 *
 * `JSON.parse` cannot enforce this domain: `JSON.parse('{"a":1,"a":2}')` returns `{"a":2}` and no
 * reviver can observe the discarded member, because the object is already built. RFC 8785
 * requires its input to be I-JSON, so the domain has to be enforced *before* canonicalization.
 * This is the single parse path for every externally supplied byte string that gets hashed.
 *
 * Errors carry a fixed code and never quote the input (§14.1).
 */

export type IJsonValue = null | boolean | string | number | IJsonValue[] | { [key: string]: IJsonValue };

export type IJsonErrorCode =
  | "INVALID_UTF8"
  | "BOM"
  | "SYNTAX"
  | "DUPLICATE_MEMBER"
  | "LONE_SURROGATE"
  | "NUMBER_DOMAIN"
  | "TRAILING_CONTENT"
  | "DEPTH_EXCEEDED";

export class IJsonError extends Error {
  readonly code: IJsonErrorCode;
  constructor(code: IJsonErrorCode) {
    // The message is the code and nothing else: no offset, no excerpt, no input byte.
    super(code);
    this.name = "IJsonError";
    this.code = code;
  }
}

/** Bounds recursion so a hostile document cannot exhaust the stack. */
const MAX_DEPTH = 64;

const isWhitespace = (ch: string): boolean => ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
const isDigit = (ch: string): boolean => ch >= "0" && ch <= "9";

class Reader {
  #text: string;
  #index = 0;

  constructor(text: string) {
    this.#text = text;
  }

  get done(): boolean {
    return this.#index >= this.#text.length;
  }

  peek(): string {
    if (this.done) throw new IJsonError("SYNTAX");
    return this.#text[this.#index] as string;
  }

  next(): string {
    const ch = this.peek();
    this.#index += 1;
    return ch;
  }

  expect(ch: string): void {
    if (this.next() !== ch) throw new IJsonError("SYNTAX");
  }

  skipWhitespace(): void {
    // Only the four JSON whitespace characters; anything else (including a comment) is syntax.
    while (!this.done && isWhitespace(this.#text[this.#index] as string)) this.#index += 1;
  }

  slice(from: number): string {
    return this.#text.slice(from, this.#index);
  }

  get index(): number {
    return this.#index;
  }
}

function parseString(reader: Reader): string {
  reader.expect('"');
  let out = "";
  for (;;) {
    const ch = reader.next();
    if (ch === '"') return out;
    if (ch === "\\") {
      const escape = reader.next();
      switch (escape) {
        case '"':
        case "\\":
        case "/":
          out += escape;
          break;
        case "b":
          out += "\b";
          break;
        case "f":
          out += "\f";
          break;
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case "u": {
          const code = readHex4(reader);
          if (code >= 0xd800 && code <= 0xdbff) {
            // A high surrogate is only valid as the first half of a well-formed pair.
            if (reader.done || reader.peek() !== "\\") throw new IJsonError("LONE_SURROGATE");
            reader.next();
            if (reader.done || reader.next() !== "u") throw new IJsonError("LONE_SURROGATE");
            const low = readHex4(reader);
            if (low < 0xdc00 || low > 0xdfff) throw new IJsonError("LONE_SURROGATE");
            out += String.fromCharCode(code, low);
          } else if (code >= 0xdc00 && code <= 0xdfff) {
            throw new IJsonError("LONE_SURROGATE");
          } else {
            out += String.fromCharCode(code);
          }
          break;
        }
        default:
          throw new IJsonError("SYNTAX");
      }
      continue;
    }
    // Unescaped control characters are not permitted in a JSON string.
    if (ch < " ") throw new IJsonError("SYNTAX");
    out += ch;
  }
}

function readHex4(reader: Reader): number {
  let value = 0;
  for (let i = 0; i < 4; i += 1) {
    const ch = reader.next();
    const digit = "0123456789abcdefABCDEF".indexOf(ch);
    if (digit < 0) throw new IJsonError("SYNTAX");
    value = value * 16 + (digit < 16 ? digit : digit - 6);
  }
  return value;
}

/**
 * Integers only, in the safe range. Fractions and exponents are rejected outright: §7 declares
 * every fractional quantity as a per-mille integer precisely so this domain can stay total.
 */
function parseNumber(reader: Reader): number {
  const start = reader.index;
  if (reader.peek() === "-") reader.next();
  if (reader.done) throw new IJsonError("SYNTAX");
  const first = reader.next();
  if (!isDigit(first)) throw new IJsonError("SYNTAX");
  if (first === "0") {
    if (!reader.done && isDigit(reader.peek())) throw new IJsonError("NUMBER_DOMAIN");
  } else {
    while (!reader.done && isDigit(reader.peek())) reader.next();
  }
  if (!reader.done) {
    const ch = reader.peek();
    if (ch === "." || ch === "e" || ch === "E") throw new IJsonError("NUMBER_DOMAIN");
  }
  const value = Number(reader.slice(start));
  if (!Number.isSafeInteger(value)) throw new IJsonError("NUMBER_DOMAIN");
  return value;
}

function parseValue(reader: Reader, depth: number): IJsonValue {
  if (depth > MAX_DEPTH) throw new IJsonError("DEPTH_EXCEEDED");
  const ch = reader.peek();
  switch (ch) {
    case "{":
      return parseObject(reader, depth);
    case "[":
      return parseArray(reader, depth);
    case '"':
      return parseString(reader);
    case "t":
      expectLiteral(reader, "true");
      return true;
    case "f":
      expectLiteral(reader, "false");
      return false;
    case "n":
      expectLiteral(reader, "null");
      return null;
    default:
      if (ch === "-" || isDigit(ch)) return parseNumber(reader);
      throw new IJsonError("SYNTAX");
  }
}

function expectLiteral(reader: Reader, literal: string): void {
  for (const ch of literal) reader.expect(ch);
}

function parseObject(reader: Reader, depth: number): IJsonValue {
  reader.expect("{");
  const result: { [key: string]: IJsonValue } = Object.create(null) as { [key: string]: IJsonValue };
  const seen = new Set<string>();
  reader.skipWhitespace();
  if (reader.peek() === "}") {
    reader.next();
    return { ...result };
  }
  for (;;) {
    reader.skipWhitespace();
    if (reader.peek() !== '"') throw new IJsonError("SYNTAX");
    const key = parseString(reader);
    if (seen.has(key)) throw new IJsonError("DUPLICATE_MEMBER");
    seen.add(key);
    reader.skipWhitespace();
    reader.expect(":");
    reader.skipWhitespace();
    result[key] = parseValue(reader, depth + 1);
    reader.skipWhitespace();
    const ch = reader.next();
    if (ch === "}") return { ...result };
    if (ch !== ",") throw new IJsonError("SYNTAX");
  }
}

function parseArray(reader: Reader, depth: number): IJsonValue {
  reader.expect("[");
  const result: IJsonValue[] = [];
  reader.skipWhitespace();
  if (reader.peek() === "]") {
    reader.next();
    return result;
  }
  for (;;) {
    reader.skipWhitespace();
    result.push(parseValue(reader, depth + 1));
    reader.skipWhitespace();
    const ch = reader.next();
    if (ch === "]") return result;
    if (ch !== ",") throw new IJsonError("SYNTAX");
  }
}

/** Decodes with a fatal UTF-8 decoder, then parses. A BOM is rejected, never stripped. */
export function parseIJson(bytes: Uint8Array): IJsonValue {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new IJsonError("INVALID_UTF8");
  }
  if (text.charCodeAt(0) === 0xfeff) throw new IJsonError("BOM");
  const reader = new Reader(text);
  reader.skipWhitespace();
  if (reader.done) throw new IJsonError("SYNTAX");
  const value = parseValue(reader, 0);
  reader.skipWhitespace();
  if (!reader.done) throw new IJsonError("TRAILING_CONTENT");
  return value;
}
