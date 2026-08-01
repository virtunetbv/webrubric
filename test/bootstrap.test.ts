import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEntrypointTree, runEntrypoint, type EntrypointResult } from "./support/entrypoint.js";

/**
 * Plan §14.1 subprocess cases 6–10. Each asserts the fail-closed output boundary of the
 * installed entrypoint: only the fixed literal reaches stderr, with the correct exit code,
 * and none of the four injected app strings appears in any byte of stdout or stderr.
 */

const INJECTED = {
  emailPath: "/customers/alice@example.com/orders",
  sourcePath: "/srv/acme-payroll-internal/db.ts",
  secret: "correct-horse-battery-staple",
  url: "https://app.internal.example/session?token=abc",
} as const;

const INJECTED_LITERAL = JSON.stringify(Object.values(INJECTED).join(" | "));

function expectNoInjectedStrings(result: EntrypointResult): void {
  const emitted = result.stdout + result.stderr;
  for (const value of Object.values(INJECTED)) {
    expect(emitted).not.toContain(value);
  }
}

function expectOnly(result: EntrypointResult, literal: string, code: number): void {
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe(literal);
  expect(result.code).toBe(code);
  expect(result.signal).toBeNull();
  expectNoInjectedStrings(result);
}

async function run(commandModuleSource: string | null, options: Parameters<typeof runEntrypoint>[1] = {}) {
  const root = createEntrypointTree(commandModuleSource);
  return await runEntrypoint(join(root, "bin", "webrubric"), options);
}

describe("§14.1 process boundary at the installed entrypoint", () => {
  it("case 6 — a dynamic-import failure of the command module emits only INTERNAL_ERROR, exit 6", async () => {
    const result = await run(`throw new Error(${INJECTED_LITERAL});\n`);
    expectOnly(result, "INTERNAL_ERROR\n", 6);
  });

  it("case 7 — a thrown unknown error carrying app strings emits only INTERNAL_ERROR, exit 6", async () => {
    const result = await run(
      `export async function main() { setTimeout(() => { throw new Error(${INJECTED_LITERAL}); }, 0); await new Promise(() => {}); }\n`,
    );
    expectOnly(result, "INTERNAL_ERROR\n", 6);
  });

  it("case 8 — an unhandled rejection with a non-Error reason emits only INTERNAL_ERROR, exit 6", async () => {
    const result = await run(
      `export async function main() { Promise.reject({ detail: ${INJECTED_LITERAL} }); await new Promise(() => {}); }\n`,
    );
    expectOnly(result, "INTERNAL_ERROR\n", 6);
  });

  it("case 9 — a downstream formatter failure reaches the boundary as INTERNAL_ERROR, exit 6", async () => {
    const result = await run(
      `function format() { throw new Error(${INJECTED_LITERAL}); }\n` +
        `export async function main() { format(); }\n`,
    );
    expectOnly(result, "INTERNAL_ERROR\n", 6);
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    it(`case 10 — ${signal} before command import emits only CANCELLED, exit 4`, async () => {
      const root = createEntrypointTree(
        `import fs from "node:fs";\n` +
          `fs.writeFileSync(process.env.WEBRUBRIC_TEST_READY_FILE, "");\n` +
          // Hangs mid-evaluation with the event loop alive: the command module never
          // finishes importing, so the signal arrives before any command code exists.
          `await new Promise(() => { setInterval(() => {}, 1000); });\n` +
          `export function main() {}\n`,
      );
      const readyFile = join(root, "ready");
      const result = await runEntrypoint(join(root, "bin", "webrubric"), {
        env: { WEBRUBRIC_TEST_READY_FILE: readyFile },
        signalOnReady: signal,
        readyFile,
      });
      expectOnly(result, "CANCELLED\n", 4);
    });
  }
});
