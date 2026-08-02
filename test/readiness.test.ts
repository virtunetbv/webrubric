import { afterEach, describe, expect, it } from "vitest";
import { RunError } from "../src/run/errors.js";
import { awaitReadiness } from "../src/run/readiness.js";
import { startFixture, type Fixture } from "./support/fixture-server.js";

/**
 * Readiness — plan §12.4. A tool-issued fetch with manual redirect handling: every hop and the
 * final URL must satisfy §7.1a origin equality *before* any body is read.
 */

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

const target = (overrides: Partial<{ readinessPath: string; expectStatus: number; timeoutMs: number; pollMs: number }> = {}) => ({
  readinessPath: "/healthz",
  expectStatus: 200,
  timeoutMs: 3_000,
  pollMs: 50,
  ...overrides,
});

async function codeFor(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RunError) return error.code;
    throw error;
  }
  throw new Error("expected readiness to fail closed");
}

describe("readiness", () => {
  it("returns once the declared status is observed", async () => {
    fixture = await startFixture((_request, response) => {
      response.writeHead(200);
      response.end("ok");
    });
    await expect(awaitReadiness(fixture.url, target())).resolves.toBeUndefined();
    expect(fixture.hits).toContain("/healthz");
  });

  it("polls until the declared status appears", async () => {
    let calls = 0;
    fixture = await startFixture((_request, response) => {
      calls += 1;
      response.writeHead(calls < 3 ? 503 : 200);
      response.end("");
    });
    await awaitReadiness(fixture.url, target());
    expect(calls).toBeGreaterThanOrEqual(3);
  });

  it("honours the declared status rather than assuming 200", async () => {
    fixture = await startFixture((_request, response) => {
      response.writeHead(204);
      response.end();
    });
    await expect(awaitReadiness(fixture.url, target({ expectStatus: 204 }))).resolves.toBeUndefined();
    expect(await codeFor(awaitReadiness(fixture.url, target({ expectStatus: 200, timeoutMs: 300 })))).toBe(
      "READINESS_TIMEOUT",
    );
  });

  it("times out with a fixed code and never hangs", async () => {
    fixture = await startFixture((_request, response) => {
      response.writeHead(500);
      response.end();
    });
    const started = Date.now();
    expect(await codeFor(awaitReadiness(fixture.url, target({ timeoutMs: 400 })))).toBe("READINESS_TIMEOUT");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("fails closed on a cross-origin redirect hop", async () => {
    fixture = await startFixture((_request, response) => {
      response.writeHead(302, { location: "https://external.example/healthz" });
      response.end();
    });
    expect(await codeFor(awaitReadiness(fixture.url, target({ timeoutMs: 500 })))).toBe(
      "CROSS_ORIGIN_REDIRECT",
    );
  });

  it("follows same-origin hops explicitly", async () => {
    fixture = await startFixture((request, response) => {
      if (request.url === "/healthz") {
        response.writeHead(302, { location: "/healthz/final" });
        response.end();
        return;
      }
      response.writeHead(200);
      response.end("ok");
    });
    await expect(awaitReadiness(fixture.url, target())).resolves.toBeUndefined();
  });

  it("fails closed when the target is unreachable for the whole window", async () => {
    expect(
      await codeFor(awaitReadiness(new URL("http://127.0.0.1:1/"), target({ timeoutMs: 400 }))),
    ).toBe("READINESS_TIMEOUT");
  });

  it("forwards no host, path, or body in the failure", async () => {
    fixture = await startFixture((_request, response) => {
      response.writeHead(500);
      response.end("correct-horse-battery-staple");
    });
    let error: RunError | undefined;
    try {
      await awaitReadiness(fixture.url, target({ timeoutMs: 300 }));
    } catch (thrown) {
      error = thrown as RunError;
    }
    const rendered = `${error?.message} ${JSON.stringify(error)}`;
    expect(rendered).not.toContain("correct-horse-battery-staple");
    expect(rendered).not.toContain(fixture.origin);
    expect(rendered).not.toContain("/healthz");
  });
});
