// Static licensing assertions. These guard the obligations that a distributed artifact
// cannot satisfy after the fact: the Apache-2.0 copy that must travel with the vendored
// seccomp profile, and the MIT copy that must travel with WebRubric's bytes in the image.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const read = (relative) => readFileSync(fileURLToPath(new URL(relative, root)));

const failures = [];
const fail = (message) => failures.push(message);

// The canonical Apache License 2.0 text, as published by apache.org and as shipped by
// moby/profiles. Anything else is not the license copy §4(a) requires.
const APACHE_2_0_SHA256 = "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30";

let apache;
try {
  apache = read("third-party/moby-profiles/LICENSE");
} catch {
  fail("third-party/moby-profiles/LICENSE is missing — the vendored profile ships without its license");
}
if (apache !== undefined) {
  const digest = createHash("sha256").update(apache).digest("hex");
  if (digest !== APACHE_2_0_SHA256) {
    fail(`third-party/moby-profiles/LICENSE is not the canonical Apache-2.0 text (sha256 ${digest})`);
  }
}

// Every distributed format that carries the profile must carry that license with it.
const packageJson = JSON.parse(read("package.json").toString("utf8"));
const files = packageJson.files ?? [];
for (const required of ["docker", "third-party", "LICENSE"]) {
  if (!files.includes(required)) {
    fail(`package.json files does not include ${required}, so the npm tarball omits it`);
  }
}
// The container image carries WebRubric's own bytes and must carry their license.
const dockerfile = read("Dockerfile").toString("utf8");
if (!/^COPY\s+LICENSE\s/m.test(dockerfile)) {
  fail("Dockerfile does not copy LICENSE into the image");
}

if (failures.length > 0) {
  for (const message of failures) console.error(`FAIL ${message}`);
  process.exit(1);
}
console.log("licensing: Apache-2.0 copy present and shipped; MIT license copied into the image");
