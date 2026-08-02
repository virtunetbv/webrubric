// A child process for the finalization interruption test.
//
// It runs the *production* finalizer and then parks forever at a chosen point, so the parent can
// SIGKILL it precisely there and observe what the destination looks like when a process dies at
// that instant. It never exits on its own and takes no action after being killed — SIGKILL cannot
// be handled, which is the whole point: no cleanup code can rescue the filesystem.
//
// `dist/` rather than `src/`: a child cannot import TypeScript, and `npm test` builds first. This
// is the same path `bin/webrubric` takes.

import { writeFileSync } from "node:fs";
import { finalizeUnit } from "../../dist/evidence/unit-writer.js";

const [, , mode, destination, marker] = process.argv;

const artifacts = {
  "unit.json": '{"a":1}\n',
  "score-input.json": '{"b":2}\n',
};

/** Never settles. The parent kills us here. */
const park = () => new Promise(() => {});

const announce = () => writeFileSync(marker, "ready");

if (mode === "before-commit") {
  // Parked with every artifact written and the commit not yet attempted.
  await finalizeUnit(destination, artifacts, {
    beforeCommit: async () => {
      announce();
      await park();
    },
  });
} else if (mode === "after-commit") {
  // Parked immediately after the commit returned.
  await finalizeUnit(destination, artifacts);
  announce();
  await park();
} else {
  process.exit(2);
}
