// Regenerates schema/manifest.v1.schema.json from the Zod source of truth.
//
// The Zod schema in src/manifest/schema.ts is authoritative; this artifact is published so that
// external tooling can read the contract without running WebRubric. `test/schema-artifact.test.ts`
// fails if the checked-in bytes stop matching what this script produces.
//
// Run with `--check` to compare without writing.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { manifestJsonSchema, MANIFEST_SCHEMA_ID } from "../dist/manifest/schema.js";
import { runJsonSchemas } from "../dist/evidence/run-schema.js";

const artifacts = [
  {
    target: fileURLToPath(new URL("../schema/manifest.v1.schema.json", import.meta.url)),
    serialized: `${JSON.stringify({ $id: MANIFEST_SCHEMA_ID, title: "WebRubric manifest v1", ...manifestJsonSchema() }, null, 2)}\n`,
  },
  {
    target: fileURLToPath(new URL("../schema/run.v1.schema.json", import.meta.url)),
    serialized: `${JSON.stringify(runJsonSchemas(), null, 2)}\n`,
  },
];

let failed = false;
for (const { target, serialized } of artifacts) {
  if (process.argv.includes("--check")) {
    let current;
    try {
      current = readFileSync(target, "utf8");
    } catch {
      console.error(`FAIL ${target} is missing — run npm run generate:schema`);
      failed = true;
      continue;
    }
    if (current !== serialized) {
      console.error(`FAIL ${target} has drifted from its Zod source of truth`);
      failed = true;
      continue;
    }
    console.log(`schema artifact matches the Zod source of truth: ${target}`);
  } else {
    writeFileSync(target, serialized);
    console.log(`wrote ${target}`);
  }
}
if (failed) process.exit(1);
