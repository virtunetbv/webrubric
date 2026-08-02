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

const target = fileURLToPath(new URL("../schema/manifest.v1.schema.json", import.meta.url));

const schema = { $id: MANIFEST_SCHEMA_ID, title: "WebRubric manifest v1", ...manifestJsonSchema() };
const serialized = `${JSON.stringify(schema, null, 2)}\n`;

if (process.argv.includes("--check")) {
  let current;
  try {
    current = readFileSync(target, "utf8");
  } catch {
    console.error("FAIL schema/manifest.v1.schema.json is missing — run npm run generate:schema");
    process.exit(1);
  }
  if (current !== serialized) {
    console.error("FAIL schema/manifest.v1.schema.json has drifted from src/manifest/schema.ts");
    process.exit(1);
  }
  console.log("schema artifact matches the Zod source of truth");
} else {
  writeFileSync(target, serialized);
  console.log(`wrote ${target}`);
}
