import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalize, jcsBytes } from "../src/hash/jcs.js";
import { fileTreeHash } from "../src/hash/file-tree.js";
import { IJsonError, parseIJson } from "../src/hash/ijson.js";

const encode = (text: string) => new TextEncoder().encode(text);

function expectRejected(bytes: Uint8Array, code: string): void {
  let thrown: unknown;
  try {
    parseIJson(bytes);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(IJsonError);
  expect((thrown as IJsonError).code).toBe(code);
}

/** Plan §11.1: the strict I-JSON domain, enforced before canonicalization rather than assumed. */
describe("strict I-JSON parsing", () => {
  it("accepts a well-formed document", () => {
    expect(parseIJson(encode('{"a":[1,"x",true,null],"b":{"c":-2}}'))).toEqual({
      a: [1, "x", true, null],
      b: { c: -2 },
    });
  });

  it("rejects duplicate member names at the top level", () => {
    // JSON.parse silently keeps the last one; this is the case that motivates the tokenizer.
    expect(JSON.parse('{"a":1,"a":2}')).toEqual({ a: 2 });
    expectRejected(encode('{"a":1,"a":2}'), "DUPLICATE_MEMBER");
  });

  it("rejects duplicate member names at depth", () => {
    expectRejected(encode('{"outer":{"inner":{"a":1,"a":2}}}'), "DUPLICATE_MEMBER");
  });

  it("rejects comments", () => {
    expectRejected(encode('{"a":1} // trailing'), "TRAILING_CONTENT");
    expectRejected(encode('{/* c */"a":1}'), "SYNTAX");
  });

  it("rejects trailing commas", () => {
    expectRejected(encode('{"a":1,}'), "SYNTAX");
    expectRejected(encode("[1,2,]"), "SYNTAX");
  });

  it("rejects trailing content after the top-level value", () => {
    expectRejected(encode('{"a":1}{"b":2}'), "TRAILING_CONTENT");
    expectRejected(encode("1 2"), "TRAILING_CONTENT");
  });

  it("rejects a lone surrogate", () => {
    expectRejected(encode('{"a":"\\uD800"}'), "LONE_SURROGATE");
    expectRejected(encode('{"a":"\\uDC00x"}'), "LONE_SURROGATE");
  });

  it("rejects invalid UTF-8 rather than substituting the replacement character", () => {
    const invalid = new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]);
    expect(new TextDecoder("utf-8").decode(invalid)).toContain("\uFFFD");
    expectRejected(invalid, "INVALID_UTF8");
  });

  it("rejects a byte-order mark rather than stripping it", () => {
    expectRejected(new Uint8Array([0xef, 0xbb, 0xbf, 0x31]), "BOM");
  });

  it("rejects numbers outside the safe-integer domain", () => {
    expectRejected(encode('{"a":1.5}'), "NUMBER_DOMAIN");
    expectRejected(encode('{"a":1e3}'), "NUMBER_DOMAIN");
    expectRejected(encode('{"a":9007199254740992}'), "NUMBER_DOMAIN");
    expectRejected(encode('{"a":01}'), "NUMBER_DOMAIN");
    expectRejected(encode('{"a":+1}'), "SYNTAX");
    expectRejected(encode('{"a":NaN}'), "SYNTAX");
  });

  it("rejects unquoted keys and bad escapes", () => {
    expectRejected(encode("{a:1}"), "SYNTAX");
    expectRejected(encode('{"a":"\\x41"}'), "SYNTAX");
  });
});

/** Plan §11.1: RFC 8785 canonicalization over the validated domain. */
describe("JCS canonicalization", () => {
  it("is invariant under key order, whitespace, and equivalent unicode escapes", () => {
    const a = parseIJson(encode('{"b":1,"a":"\u00e9"}'));
    const b = parseIJson(encode('{\n  "a": "\\u00e9",\n  "b": 1\n}'));
    expect(canonicalize(a)).toBe(canonicalize(b));
    expect(canonicalize(a)).toBe('{"a":"é","b":1}');
  });

  it("sorts members by UTF-16 code unit and preserves array order", () => {
    expect(canonicalize({ b: 1, a: 2, A: 3 })).toBe('{"A":3,"a":2,"b":1}');
    expect(canonicalize([3, 1, 2])).toBe("[3,1,2]");
  });

  it("escapes exactly what RFC 8785 requires", () => {
    expect(canonicalize({ k: '"\\\n\t\u0001é' })).toBe('{"k":"\\"\\\\\\n\\t\\u0001é"}');
  });

  it("changes when any value changes", () => {
    expect(jcsBytes({ a: 1 })).not.toEqual(jcsBytes({ a: 2 }));
  });
});

/** Plan §11.1 lines 634–644. */
describe("fileTreeHash", () => {
  const makeRoot = () => mkdtempSync(join(tmpdir(), "webrubric-tree-"));

  it("distinguishes trees whose naive path concatenation would collide", () => {
    const one = makeRoot();
    mkdirSync(join(one, "a"));
    writeFileSync(join(one, "a", "bc"), "x");
    const two = makeRoot();
    mkdirSync(join(two, "ab"));
    writeFileSync(join(two, "ab", "c"), "x");
    expect(fileTreeHash(one)).not.toBe(fileTreeHash(two));
  });

  it("is stable and independent of traversal order", () => {
    const build = (order: readonly string[]) => {
      const root = makeRoot();
      for (const name of order) writeFileSync(join(root, name), name);
      return fileTreeHash(root);
    };
    expect(build(["a", "b", "c"])).toBe(build(["c", "b", "a"]));
  });

  it("rejects two filenames that differ in bytes but are equal after NFC", () => {
    const root = makeRoot();
    writeFileSync(join(root, "e\u0301"), "decomposed");
    writeFileSync(join(root, "\u00e9"), "precomposed");
    expect(() => fileTreeHash(root)).toThrow(/NORMALIZATION_COLLISION/);
  });

  it("rejects a non-UTF-8 filename", () => {
    const root = makeRoot();
    writeFileSync(Buffer.concat([Buffer.from(join(root, "bad-")), Buffer.from([0xff])]), "x");
    expect(() => fileTreeHash(root)).toThrow(/INVALID_UTF8_NAME/);
  });

  it("rejects a symlink under the hashed root", () => {
    const root = makeRoot();
    writeFileSync(join(root, "real"), "x");
    symlinkSync(join(root, "real"), join(root, "link"));
    expect(() => fileTreeHash(root)).toThrow(/NON_REGULAR_ENTRY/);
  });

  it("gives an empty directory a real hash, distinct from the excluded sentinel", () => {
    const empty = makeRoot();
    const hash = fileTreeHash(empty);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toBeNull();
    // Distinct from any non-empty tree, and never conflated with `null` (§7.3a).
    const nonEmpty = makeRoot();
    writeFileSync(join(nonEmpty, "f"), "");
    expect(hash).not.toBe(fileTreeHash(nonEmpty));
  });

  it("can exclude a named subtree, as fixtureHash excludes holdout/", () => {
    const root = makeRoot();
    writeFileSync(join(root, "manifest.json"), "{}");
    mkdirSync(join(root, "holdout"));
    writeFileSync(join(root, "holdout", "secret.json"), "{}");
    const withHoldout = fileTreeHash(root);
    const withoutHoldout = fileTreeHash(root, { exclude: ["holdout"] });
    expect(withHoldout).not.toBe(withoutHoldout);

    const bare = makeRoot();
    writeFileSync(join(bare, "manifest.json"), "{}");
    expect(withoutHoldout).toBe(fileTreeHash(bare));
  });

  it("rejects an unreadable directory rather than hashing a partial tree", () => {
    const root = makeRoot();
    const locked = join(root, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "f"), "x");
    chmodSync(locked, 0o000);
    expect(() => fileTreeHash(root)).toThrow();
    chmodSync(locked, 0o755);
  });
});
