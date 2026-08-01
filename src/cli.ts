import { parseArgs } from "node:util";
import { readDoctorEnvironment } from "./doctor/environment.js";
import { evaluateDoctor, formatDoctorReport } from "./doctor/evaluate.js";

/**
 * Argument parsing and per-command exit mapping only (plan §6.3, §7.4). Exit codes 4
 * (CANCELLED) and 6 (INTERNAL_ERROR) belong to the process boundary in `bin/webrubric` and
 * are never produced here.
 */

const USAGE = "usage: webrubric doctor";

function doctor(): 0 | 3 {
  const report = evaluateDoctor(readDoctorEnvironment());
  process.stdout.write(`${formatDoctorReport(report)}\n`);
  return report.exitCode;
}

export async function main(argv: readonly string[]): Promise<void> {
  let positionals: string[];
  try {
    ({ positionals } = parseArgs({ args: [...argv], allowPositionals: true, strict: true, options: {} }));
  } catch {
    // A usage error is exit 3 (§7.4), not an internal error; the parser's own message is
    // not forwarded.
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 3;
    return;
  }

  const command = positionals[0];
  if (command === "doctor" && positionals.length === 1) {
    process.exitCode = doctor();
    return;
  }

  process.stderr.write(`${USAGE}\n`);
  process.exitCode = 3;
}
