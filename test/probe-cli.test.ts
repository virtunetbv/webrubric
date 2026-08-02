import { afterEach, describe, expect, it } from "vitest";
import { REPO_ENTRYPOINT, runEntrypoint } from "./support/entrypoint.js";
import { startFixture, jsonState, type Fixture } from "./support/fixture-server.js";
import { VALID_ENV, mutate, shortTimeouts, validManifest, writeManifest } from "./support/manifest.js";

/**
 * `probe` at the installed entrypoint — plan §7.1 and §7.4. The probe is a tool-issued GET, so
 * this exercises the real public command with no browser involved.
 */

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

const cli = (args: readonly string[]) => runEntrypoint(REPO_ENTRYPOINT, { args, env: { ...VALID_ENV } });

const probeArgs = (manifestPath: string, origin: string) => [
  "probe",
  "--manifest",
  manifestPath,
  "--base-url",
  `${origin}/`,
];

describe("probe at the installed entrypoint", () => {
  it("prints exactly one digest line and nothing else", async () => {
    fixture = await startFixture(
      jsonState(JSON.stringify({ catalogue: { itemCount: 12 }, orders: { count: 3 } })),
    );
    const result = await cli(probeArgs(writeManifest(validManifest()), fixture.origin));

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toMatch(/^sha256:[0-9a-f]{64}\n$/);
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
  });

  it("never prints the response, the projection, the host, or the path", async () => {
    fixture = await startFixture(
      jsonState(
        JSON.stringify({
          catalogue: { itemCount: 12 },
          orders: { count: 3 },
          leak: "correct-horse-battery-staple",
        }),
      ),
    );
    const result = await cli(probeArgs(writeManifest(validManifest()), fixture.origin));
    const emitted = result.stdout + result.stderr;
    for (const forbidden of [
      "correct-horse-battery-staple",
      "itemCount",
      "/api/benchmark-state",
      fixture.origin,
      "127.0.0.1",
    ]) {
      expect(emitted, forbidden).not.toContain(forbidden);
    }
  });

  it("exits 4 with a fixed code when the target is unreachable", async () => {
    const result = await cli(probeArgs(writeManifest(shortTimeouts(validManifest())), "http://127.0.0.1:1"));
    expect(result.code).toBe(4);
    expect(result.stderr).toBe("ERROR PROBE_UNREACHABLE\n");
    expect(result.stdout).toBe("");
  });

  it("exits 4 when the response is not strict I-JSON", async () => {
    fixture = await startFixture(jsonState('{"catalogue":{"itemCount":12},}'));
    const result = await cli(probeArgs(writeManifest(validManifest()), fixture.origin));
    expect(result.code).toBe(4);
    expect(result.stderr).toBe("ERROR PROBE_UNPARSEABLE\n");
  });

  /**
   * Finding 2. The boundary must hand the parser exact bytes. Decoding first turned an invalid
   * UTF-8 sequence into U+FFFD and stripped a BOM, so a response the strict parser must reject
   * produced a digest instead.
   */
  it("exits 4 on an invalid UTF-8 byte in the response body", async () => {
    const valid = Buffer.from(JSON.stringify({ catalogue: { itemCount: 12 }, orders: { count: 3 } }), "utf8");
    // A lone 0xFF is not valid UTF-8 anywhere; splice it inside the JSON text.
    const corrupted = Buffer.concat([valid.subarray(0, 10), Buffer.from([0xff]), valid.subarray(10)]);
    fixture = await startFixture((request, response) => {
      if (request.url === "/api/benchmark-state") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(corrupted);
        return;
      }
      response.writeHead(200);
      response.end("ok");
    });
    const result = await cli(probeArgs(writeManifest(validManifest()), fixture.origin));
    expect(result.code).toBe(4);
    expect(result.stderr).toBe("ERROR PROBE_UNPARSEABLE\n");
    expect(result.stdout).toBe("");
  });

  it("exits 4 on a byte-order mark rather than stripping it", async () => {
    const body = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify({ catalogue: { itemCount: 12 }, orders: { count: 3 } }), "utf8"),
    ]);
    fixture = await startFixture((request, response) => {
      if (request.url === "/api/benchmark-state") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(body);
        return;
      }
      response.writeHead(200);
      response.end("ok");
    });
    const result = await cli(probeArgs(writeManifest(validManifest()), fixture.origin));
    expect(result.code).toBe(4);
    expect(result.stderr).toBe("ERROR PROBE_UNPARSEABLE\n");
    expect(result.stdout).toBe("");
  });

  it("exits 4 when a pointer does not resolve", async () => {
    fixture = await startFixture(jsonState(JSON.stringify({ catalogue: { itemCount: 12 } })));
    const result = await cli(probeArgs(writeManifest(validManifest()), fixture.origin));
    expect(result.code).toBe(4);
    expect(result.stderr).toBe("ERROR PROBE_POINTER_UNRESOLVED\n");
  });

  it("exits 4 on a cross-origin redirect", async () => {
    fixture = await startFixture((_request, response) => {
      response.writeHead(302, { location: "https://external.example/leak" });
      response.end();
    });
    const result = await cli(probeArgs(writeManifest(validManifest()), fixture.origin));
    expect(result.code).toBe(4);
    expect(result.stderr).toBe("ERROR CROSS_ORIGIN_REDIRECT\n");
  });

  it("exits 3, not 4, on a manifest or CLI error", async () => {
    const unreadable = await cli(["probe", "--manifest", "/nonexistent.json", "--base-url", "http://127.0.0.1:1/"]);
    expect(unreadable.code).toBe(3);
    expect(unreadable.stderr).toBe("ERROR MANIFEST_UNREADABLE\n");

    const badBase = await cli(["probe", "--manifest", writeManifest(validManifest()), "--base-url", "https://a.example/app"]);
    expect(badBase.code).toBe(3);
    expect(badBase.stderr).toBe("ERROR BASE_URL_INVALID\n");

    const invalidManifest = await cli(
      probeArgs(writeManifest(mutate((m) => (m.dataClass = "production"))), "http://127.0.0.1:1"),
    );
    expect(invalidManifest.code).toBe(3);
    expect(invalidManifest.stderr).toBe("ERROR MANIFEST_SCHEMA_INVALID\n");

    const missingBase = await cli(["probe", "--manifest", writeManifest(validManifest())]);
    expect(missingBase.code).toBe(3);
    expect(missingBase.stderr).toContain("usage:");
  });
});
