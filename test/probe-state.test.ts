import { afterEach, describe, expect, it } from "vitest";
import { RunError } from "../src/run/errors.js";
import { observeState } from "../src/run/state.js";
import { startFixture, jsonState, type Fixture } from "./support/fixture-server.js";

/**
 * Prepared-state observation — plan §7.1 and §11.1. The probe is a tool-issued read-only GET,
 * not a page navigation, so it is fully exercisable without a browser.
 */

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

const POINTERS = ["/catalogue/itemCount", "/orders/count"] as const;

async function digestFor(body: string, pointers: readonly string[] = POINTERS): Promise<string> {
  fixture = await startFixture(jsonState(body));
  return observeState(fixture.url, { path: "/api/benchmark-state", pointers }, { timeoutMs: 5_000 });
}

async function codeFor(body: string, pointers: readonly string[] = POINTERS): Promise<string> {
  try {
    await digestFor(body, pointers);
  } catch (error) {
    if (error instanceof RunError) return error.code;
    throw error;
  }
  throw new Error("expected the probe to fail closed, but it produced a digest");
}

describe("prepared-state probe", () => {
  it("produces a sha256 digest of the sorted pointer projection", async () => {
    const digest = await digestFor(JSON.stringify({ catalogue: { itemCount: 12 }, orders: { count: 3 } }));
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("is invariant to key order and whitespace in the response, and to pointer input order", async () => {
    const a = await digestFor(JSON.stringify({ catalogue: { itemCount: 12 }, orders: { count: 3 } }));
    await fixture?.close();
    const b = await digestFor('{\n "orders": { "count": 3 },\n "catalogue": { "itemCount": 12 }\n}');
    expect(b).toBe(a);
  });

  it("changes when any projected value changes", async () => {
    const a = await digestFor(JSON.stringify({ catalogue: { itemCount: 12 }, orders: { count: 3 } }));
    await fixture?.close();
    const b = await digestFor(JSON.stringify({ catalogue: { itemCount: 13 }, orders: { count: 3 } }));
    expect(b).not.toBe(a);
  });

  it("ignores response fields no pointer names", async () => {
    const a = await digestFor(JSON.stringify({ catalogue: { itemCount: 12 }, orders: { count: 3 } }));
    await fixture?.close();
    const b = await digestFor(
      JSON.stringify({ catalogue: { itemCount: 12 }, orders: { count: 3 }, unrelated: "ignored" }),
    );
    expect(b).toBe(a);
  });

  it("rejects a response the strict I-JSON parser refuses", async () => {
    expect(await codeFor('{"catalogue":{"itemCount":12},"catalogue":{"itemCount":13}}')).toBe(
      "PROBE_UNPARSEABLE",
    );
    expect(await codeFor('{"catalogue":{"itemCount":12},}')).toBe("PROBE_UNPARSEABLE");
  });

  /** §11.1: the probe value domain is null, boolean, string, safe integer, or array of those. */
  it("rejects a value outside the probe domain", async () => {
    const outside = [
      JSON.stringify({ catalogue: { itemCount: 1.5 }, orders: { count: 3 } }),
      JSON.stringify({ catalogue: { itemCount: 9007199254740993 }, orders: { count: 3 } }),
      JSON.stringify({ catalogue: { itemCount: { nested: 1 } }, orders: { count: 3 } }),
      JSON.stringify({ catalogue: { itemCount: [[1]] }, orders: { count: 3 } }),
    ];
    for (const body of outside) {
      const code = await codeFor(body);
      expect(["PROBE_UNPARSEABLE", "PROBE_VALUE_DOMAIN"], body).toContain(code);
      await fixture?.close();
    }
  });

  it("accepts the whole permitted domain", async () => {
    const digest = await digestFor(
      JSON.stringify({ a: null, b: true, c: "text", d: 42, e: [null, false, "x", 7] }),
      ["/a", "/b", "/c", "/d", "/e"],
    );
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("fails closed on an unresolvable pointer", async () => {
    expect(await codeFor(JSON.stringify({ catalogue: { itemCount: 12 } }))).toBe(
      "PROBE_POINTER_UNRESOLVED",
    );
  });

  it("fails closed when the target is unreachable", async () => {
    let code: string | undefined;
    try {
      await observeState(new URL("http://127.0.0.1:1/"), { path: "/api/x", pointers: ["/a"] }, {
        timeoutMs: 2_000,
      });
    } catch (error) {
      code = (error as RunError).code;
    }
    expect(code).toBe("PROBE_UNREACHABLE");
  });

  it("fails closed on a cross-origin redirect, before reading any body", async () => {
    fixture = await startFixture((_request, response) => {
      response.writeHead(302, { location: "https://external.example/leak" });
      response.end();
    });
    let code: string | undefined;
    try {
      await observeState(fixture.url, { path: "/api/benchmark-state", pointers: ["/a"] }, {
        timeoutMs: 2_000,
      });
    } catch (error) {
      code = (error as RunError).code;
    }
    expect(code).toBe("CROSS_ORIGIN_REDIRECT");
  });

  it("follows a same-origin redirect explicitly", async () => {
    fixture = await startFixture((request, response) => {
      if (request.url === "/api/benchmark-state") {
        response.writeHead(302, { location: "/api/final-state" });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ a: 1 }));
    });
    const digest = await observeState(fixture.url, { path: "/api/benchmark-state", pointers: ["/a"] }, {
      timeoutMs: 5_000,
    });
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("never places the response or the projection in the thrown error", async () => {
    fixture = await startFixture(
      jsonState(JSON.stringify({ catalogue: { itemCount: "correct-horse-battery-staple" } })),
    );
    let error: RunError | undefined;
    try {
      await observeState(fixture.url, { path: "/api/benchmark-state", pointers: ["/orders/count"] }, {
        timeoutMs: 2_000,
      });
    } catch (thrown) {
      error = thrown as RunError;
    }
    const rendered = `${error?.message} ${error?.code} ${JSON.stringify(error)}`;
    expect(rendered).not.toContain("correct-horse-battery-staple");
    expect(rendered).not.toContain(fixture.origin);
    expect(rendered).not.toContain("/api/benchmark-state");
  });
});
