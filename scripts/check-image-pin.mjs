// S0 container check. Everything the runtime Playwright-version assertion depends on is
// checked statically here: the base image is digest-pinned, and the FROM tag, the version
// the image declares, the dependency pin, and the locked version are one value. With
// --registry, the pinned digest is also verified against the registry's answer for the tag.
//
// This is deliberately not an integration test: no image is pulled and no browser is opened.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const read = (relative) => readFileSync(fileURLToPath(new URL(relative, root)), "utf8");

const failures = [];
const fail = (message) => failures.push(message);

const dockerfile = read("Dockerfile");
const packageJson = JSON.parse(read("package.json"));
const packageLock = JSON.parse(read("package-lock.json"));

const from = /^FROM\s+mcr\.microsoft\.com\/playwright:v(\S+?)-noble@(sha256:[0-9a-f]{64})\s*$/m.exec(dockerfile);
if (from === null) {
  fail("Dockerfile has no digest-pinned mcr.microsoft.com/playwright:v<version>-noble FROM line");
}

// The version marker must be authored into the image filesystem by this build, never taken
// from an environment variable a caller can set (S0-M1). This resists environment override and
// the unprivileged runtime user; it does not resist the container operator or a derived image.
const declared = /printf\s+'(\d+\.\d+\.\d+)\\n'\s*>\s*\/etc\/webrubric\/image-playwright-version/.exec(
  dockerfile,
);
if (declared === null) {
  fail("Dockerfile does not write /etc/webrubric/image-playwright-version with a literal version");
}
if (/WEBRUBRIC_IMAGE_PLAYWRIGHT_VERSION/.test(dockerfile)) {
  fail("Dockerfile reintroduces an environment variable as the version marker");
}

const dependencyPin = packageJson.dependencies?.playwright;
const lockedVersion = packageLock.packages?.["node_modules/playwright"]?.version;

const versions = {
  "Dockerfile FROM tag": from?.[1],
  "Dockerfile image metadata version": declared?.[1],
  "package.json dependency pin": dependencyPin,
  "package-lock.json resolved version": lockedVersion,
};
const distinct = new Set(Object.values(versions).filter((value) => value !== undefined));
if (distinct.size !== 1) {
  fail(`Playwright versions disagree: ${JSON.stringify(versions)}`);
}

// §20: exact versions only — a range would let the locked version drift away from the image.
for (const field of ["dependencies", "devDependencies"]) {
  for (const [name, range] of Object.entries(packageJson[field] ?? {})) {
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(range)) {
      fail(`${field}.${name} is not an exact version: ${range}`);
    }
  }
}

if (process.argv.includes("--registry") && from !== null) {
  const tag = `v${from[1]}-noble`;
  const response = await fetch(`https://mcr.microsoft.com/v2/playwright/manifests/${tag}`, {
    headers: {
      accept: [
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
        "application/vnd.docker.distribution.manifest.v2+json",
      ].join(", "),
    },
  });
  if (!response.ok) {
    fail(`registry lookup for ${tag} failed with HTTP ${response.status}`);
  } else {
    const digest = response.headers.get("docker-content-digest");
    if (digest !== from[2]) {
      fail(`registry reports ${digest} for ${tag}, Dockerfile pins ${from[2]}`);
    } else {
      console.log(`registry: ${tag} resolves to the pinned ${digest}`);
    }
  }
}

if (failures.length > 0) {
  for (const message of failures) console.error(`FAIL ${message}`);
  process.exit(1);
}
console.log(`image pin consistent: playwright ${[...distinct][0]}, base digest ${from[2]}`);
