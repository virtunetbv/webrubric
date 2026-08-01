import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The installed entrypoint artifact itself — never a re-implementation of it. */
export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const REPO_ENTRYPOINT = join(REPO_ROOT, "bin", "webrubric");

export interface EntrypointResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * A tree laid out exactly like an installed package — the real entrypoint bytes plus a
 * command module supplied by the caller. The entrypoint resolves `../dist/cli.js` relative
 * to its own location, so it must be copied rather than referenced.
 */
export function createEntrypointTree(commandModuleSource: string | null): string {
  const root = mkdtempSync(join(tmpdir(), "webrubric-entrypoint-"));
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "package.json"), '{"type":"module"}\n');
  const entrypoint = join(root, "bin", "webrubric");
  copyFileSync(REPO_ENTRYPOINT, entrypoint);
  chmodSync(entrypoint, 0o755);
  if (!readFileSync(entrypoint).equals(readFileSync(REPO_ENTRYPOINT))) {
    throw new Error("copied entrypoint differs from the installed artifact");
  }
  if (commandModuleSource !== null) {
    writeFileSync(join(root, "dist", "cli.js"), commandModuleSource);
  }
  return root;
}

export interface RunOptions {
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly signalOnReady?: NodeJS.Signals;
  readonly readyFile?: string;
}

export function runEntrypoint(entrypoint: string, options: RunOptions = {}): Promise<EntrypointResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entrypoint, ...(options.args ?? [])], {
      env: { PATH: process.env["PATH"] ?? "", ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));

    const signalOnReady = options.signalOnReady;
    const readyFile = options.readyFile;
    if (signalOnReady !== undefined && readyFile !== undefined) {
      const deadline = Date.now() + 10_000;
      const poll = setInterval(() => {
        if (existsSync(readyFile)) {
          clearInterval(poll);
          child.kill(signalOnReady);
        } else if (Date.now() > deadline) {
          clearInterval(poll);
          child.kill("SIGKILL");
          reject(new Error("child never reported readiness"));
        }
      }, 10);
    }
  });
}
