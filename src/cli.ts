import { parseArgs } from "node:util";
import { readDoctorEnvironment } from "./doctor/environment.js";
import { evaluateDoctor, formatDoctorReport } from "./doctor/evaluate.js";
import { ValidationFailure, formatFindings, type Finding } from "./manifest/errors.js";
import { loadManifest } from "./manifest/load.js";
import { formatSchedule } from "./manifest/schedule.js";
import { checkSameOrigin } from "./manifest/paths.js";
import { parseBaseUrl } from "./manifest/url.js";

/**
 * Argument parsing and per-command exit mapping only (plan §6.3, §7.4). Exit codes 4
 * (CANCELLED) and 6 (INTERNAL_ERROR) belong to the process boundary in `bin/webrubric` and
 * are never produced here.
 */

const USAGE = [
  "usage:",
  "  webrubric doctor",
  "  webrubric validate --manifest <path> [--include-holdout]",
  "  webrubric run --manifest <path> --base-url <url> --label <name> --out <dir>",
  "                --unit-ordinal <N> [--include-holdout]",
].join("\n");

/**
 * Every option is parsed as `multiple` so a repeated flag is visible rather than silently
 * last-wins, and each command declares exactly the options it accepts. An option a command does
 * not use is a usage error, not something to ignore — `doctor` in particular accepts none.
 */
const OPTIONS = {
  manifest: { type: "string", multiple: true },
  "base-url": { type: "string", multiple: true },
  label: { type: "string", multiple: true },
  out: { type: "string", multiple: true },
  "unit-ordinal": { type: "string", multiple: true },
  "include-holdout": { type: "boolean", multiple: true },
} as const;

type OptionName = keyof typeof OPTIONS;
type RawOptions = Partial<Record<OptionName, string[] | boolean[]>>;
type Options = Partial<Record<OptionName, string | boolean>>;

const ACCEPTED: Readonly<Record<string, readonly OptionName[]>> = {
  doctor: [],
  validate: ["manifest", "include-holdout"],
  run: ["manifest", "base-url", "label", "out", "unit-ordinal", "include-holdout"],
};

/** Collapses the parsed options for one command, rejecting unaccepted and repeated flags. */
function selectOptions(command: string, raw: RawOptions): Options | null {
  const accepted = ACCEPTED[command];
  if (accepted === undefined) return null;
  const selected: Options = {};
  for (const [name, occurrences] of Object.entries(raw) as [OptionName, string[] | boolean[]][]) {
    if (!accepted.includes(name)) return null;
    if (occurrences.length !== 1) return null;
    const only = occurrences[0];
    if (only === undefined) return null;
    selected[name] = only;
  }
  return selected;
}

/** Label domain: one non-empty, non-whitespace, control-free, bounded token (§7.3a identity). */
function isValidLabel(label: string): boolean {
  if (label.length === 0 || label.length > 64) return false;
  if (label.trim() === "") return false;
  for (let index = 0; index < label.length; index += 1) {
    const code = label.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

function fail(findings: readonly Finding[]): 3 {
  process.stderr.write(`${formatFindings(findings)}\n`);
  return 3;
}

function usage(): 3 {
  process.stderr.write(`${USAGE}\n`);
  return 3;
}

function doctor(): 0 | 3 {
  const report = evaluateDoctor(readDoctorEnvironment());
  process.stdout.write(`${formatDoctorReport(report)}\n`);
  return report.exitCode;
}

/**
 * `validate` prints the selected schedule — operator-authored ids only — and exits 0. The
 * schedule it prints is exactly what `run` would execute for the same flags.
 */
function validate(options: Options): 0 | 3 {
  const manifestPath = options.manifest;
  if (typeof manifestPath !== "string") return usage();
  try {
    const loaded = loadManifest(manifestPath, { includeHoldout: options["include-holdout"] === true });
    process.stdout.write(`${formatSchedule(loaded.schedule)}\n`);
    process.stdout.write(`manifestHash ${loaded.manifestHash}\n`);
    process.stdout.write("VALID\n");
    return 0;
  } catch (error) {
    if (error instanceof ValidationFailure) return fail(error.findings);
    throw error;
  }
}

/**
 * S1 `run` is preflight only. It invokes the same parser, schema validator, invariant validator,
 * base-url validator, and schedule selector as `validate`, before any later-slice path — so an
 * unsupported selected schedule is rejected with the identical message, whether or not the
 * operator ran `validate` first (§7.3, s5-1). Nothing here imports or opens a browser.
 */
function run(options: Options): 3 {
  const manifestPath = options.manifest;
  const baseUrlValue = options["base-url"];
  const label = options.label;
  const out = options.out;
  const ordinalValue = options["unit-ordinal"];
  if (
    typeof manifestPath !== "string" ||
    typeof baseUrlValue !== "string" ||
    typeof label !== "string" ||
    typeof out !== "string" ||
    typeof ordinalValue !== "string"
  ) {
    return usage();
  }

  const baseUrl = parseBaseUrl(baseUrlValue);
  if (baseUrl === null) return fail([{ code: "BASE_URL_INVALID" }]);

  // The label becomes part of a persisted run-unit identity and is compared across units
  // (§7.3a), so it must be a single meaningful token: non-empty, not whitespace only, free of
  // control characters that could forge an output line, and bounded. The value is never echoed.
  if (!isValidLabel(label)) return fail([{ code: "LABEL_INVALID" }]);

  // The output directory is an operator path. S1 validates only that it is a usable string —
  // creating it, resolving it, and detecting collisions is S2's job, so nothing here touches the
  // filesystem. The value is never echoed.
  if (out === "" || out.includes("\u0000")) return fail([{ code: "OUT_INVALID" }]);

  let loaded;
  try {
    loaded = loadManifest(manifestPath, { includeHoldout: options["include-holdout"] === true });
  } catch (error) {
    if (error instanceof ValidationFailure) return fail(error.findings);
    throw error;
  }

  const ordinal = Number(ordinalValue);
  if (
    !/^[0-9]+$/.test(ordinalValue) ||
    !Number.isSafeInteger(ordinal) ||
    ordinal < 1 ||
    ordinal > loaded.manifest.runUnits.required
  ) {
    return fail([{ code: "UNIT_ORDINAL_OUT_OF_RANGE" }]);
  }

  // The post-resolution half of §7.1a, which needs a runtime base URL and therefore lives here
  // rather than in `validate`. Executed before any later-slice path.
  const originFindings = checkSameOrigin(loaded.manifest, baseUrl);
  if (originFindings.length > 0) return fail(originFindings);

  // Preflight passed. Collection is S2; failing closed is the honest answer, not a partial run.
  return fail([{ code: "RUN_NOT_IMPLEMENTED" }]);
}

export async function main(argv: readonly string[]): Promise<void> {
  let positionals: string[];
  let raw: RawOptions;
  try {
    const parsed = parseArgs({ args: [...argv], allowPositionals: true, strict: true, options: OPTIONS });
    positionals = parsed.positionals;
    raw = parsed.values as RawOptions;
  } catch {
    // A usage error is exit 3 (§7.4), not an internal error; the parser's own message is
    // not forwarded.
    process.exitCode = usage();
    return;
  }

  const command = positionals[0];
  if (positionals.length !== 1 || command === undefined) {
    process.exitCode = usage();
    return;
  }

  // Options are validated against the selected command before it runs, so a cross-command or
  // repeated option is a usage error rather than something the command quietly ignores.
  const options = selectOptions(command, raw);
  if (options === null) {
    process.exitCode = usage();
    return;
  }

  switch (command) {
    case "doctor":
      process.exitCode = doctor();
      return;
    case "validate":
      process.exitCode = validate(options);
      return;
    case "run":
      process.exitCode = run(options);
      return;
    default:
      process.exitCode = usage();
  }
}
