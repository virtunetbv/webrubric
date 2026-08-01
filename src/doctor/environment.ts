import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, parse } from "node:path";
import type { AfAlgProbe, DoctorEnvironment, UserNamespaceProbe } from "./evaluate.js";

/**
 * The version the build authored into the image, at a fixed absolute path. It is deliberately
 * not an environment variable: a variable lets any caller assert a matching version, which is
 * how this check was first found to be worthless.
 *
 * What this establishes: the value cannot be overridden by the environment, and the
 * unprivileged process cannot rewrite it in an unmodified image.
 *
 * What it does not establish: anything against the container operator or a derived-image
 * author. A bind mount over this path, or a derived image that rewrites it as root, replaces it
 * freely. `doctor` compares the resolved package version against a build-authored marker — it
 * is a precondition check, not attestation of the OCI image or of the installed browser.
 * Confirming that the running image is the pinned digest belongs to whatever orchestrates the
 * run; that the browser actually works under the profile is gated separately by CI.
 *
 * `scripts/check-image-pin.mjs` binds the value the Dockerfile writes to the FROM tag, the
 * dependency pin, and the lockfile.
 */
const IMAGE_METADATA_PATH = "/etc/webrubric/image-playwright-version";

/** Absolute paths only — never resolved through PATH, which a caller controls. */
const UNSHARE_PATH = "/usr/bin/unshare";
const TRUE_PATH = "/usr/bin/true";
const PYTHON_PATH = "/usr/bin/python3";

/**
 * Fixed script, no interpolation. It reports through its exit status alone, so no interpreter
 * output or exception text is ever read: 10 the socket was created, 11 it was refused with
 * EPERM (1) or EACCES (13), 12 it failed with some other errno. Anything else — an interpreter
 * that is missing or errors, a signal, a timeout — is not a controlled result.
 * 38 is AF_ALG and 5 is SOCK_SEQPACKET, written numerically so the probe does not depend on
 * the constants being exposed.
 */
const AF_ALG_PROBE_SCRIPT = [
  "import socket, sys",
  "try:",
  "    s = socket.socket(38, 5, 0)",
  "except OSError as e:",
  "    sys.exit(11 if e.errno in (1, 13) else 12)",
  "else:",
  "    s.close()",
  "    sys.exit(10)",
].join("\n");

const AF_ALG_SOCKET_CREATED = 10;
const AF_ALG_REFUSED = 11;

/** Resolved from the installation itself, never from the declared dependency range. */
function readPackagePlaywrightVersion(): string | null {
  try {
    const require = createRequire(import.meta.url);
    let directory = dirname(require.resolve("playwright"));
    const { root } = parse(directory);
    for (;;) {
      const manifestPath = join(directory, "package.json");
      let manifest: unknown;
      try {
        manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      } catch {
        manifest = undefined;
      }
      if (
        typeof manifest === "object" &&
        manifest !== null &&
        (manifest as { name?: unknown }).name === "playwright" &&
        typeof (manifest as { version?: unknown }).version === "string"
      ) {
        return (manifest as { version: string }).version;
      }
      if (directory === root) return null;
      directory = dirname(directory);
    }
  } catch {
    return null;
  }
}

function readImagePlaywrightVersion(): string | null {
  let recorded: string;
  try {
    recorded = readFileSync(IMAGE_METADATA_PATH, "utf8").trim();
  } catch {
    return null;
  }
  // Shape-checked before it can reach output, so nothing arbitrary is ever echoed.
  return /^\d+\.\d+\.\d+$/.test(recorded) ? recorded : null;
}

function readSeccompMode(): number | null {
  try {
    const status = readFileSync("/proc/self/status", "utf8");
    const matched = /^Seccomp:\s+(\d+)$/m.exec(status);
    return matched?.[1] === undefined ? null : Number.parseInt(matched[1], 10);
  } catch {
    return null;
  }
}

/**
 * Attempts exactly the operation Chromium's sandbox needs: creating a user namespace. Docker's
 * default profile allows `unshare` only with CAP_SYS_ADMIN, so this fails under the default
 * and succeeds under the profile WebRubric requires. No output of the probe is read; only its
 * exit status is.
 */
function probeUserNamespace(): UserNamespaceProbe {
  const result = spawnSync(UNSHARE_PATH, ["--user", TRUE_PATH], {
    stdio: "ignore",
    timeout: 5_000,
  });
  if (result.error !== undefined || result.status === null) return "unavailable";
  return result.status === 0 ? "allowed" : "denied";
}

/**
 * Attempts the kernel crypto API the required profile denies. Permissive defaults — Podman
 * 4.9.3's among them — allow it, so this is what separates the required policy from a default
 * that happens to permit user namespaces. Only the exit status is read; stdio is discarded.
 */
function probeAfAlg(): AfAlgProbe {
  const result = spawnSync(PYTHON_PATH, ["-c", AF_ALG_PROBE_SCRIPT], {
    stdio: "ignore",
    timeout: 5_000,
  });
  if (result.error !== undefined || result.status === null) return "unavailable";
  if (result.status === AF_ALG_REFUSED) return "denied";
  if (result.status === AF_ALG_SOCKET_CREATED) return "allowed";
  return "unavailable";
}

export function readDoctorEnvironment(): DoctorEnvironment {
  return {
    packagePlaywrightVersion: readPackagePlaywrightVersion(),
    imagePlaywrightVersion: readImagePlaywrightVersion(),
    uid: process.getuid?.() ?? null,
    seccompMode: readSeccompMode(),
    userNamespaceProbe: probeUserNamespace(),
    afAlgProbe: probeAfAlg(),
  };
}
