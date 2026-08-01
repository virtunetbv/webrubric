// Static contract for docker/seccomp-profile.json.
//
// The profile is the current Docker default with two deliberate differences and nothing else
// (see docs/seccomp.md). This file fails closed on any drift — in either direction. A rule
// removed from the upstream baseline is as much a defect as a permission added: deleting the
// capability-gated rules once broke Chromium's sandbox, which needs `chroot` under the
// runtime's default CAP_SYS_CHROOT.
//
// The complete gate is the SHA-256 over the profile's raw bytes. The semantic checks below are
// kept because they name *what* drifted, but they are projections: a same-count syscall
// substitution, an errno change, or an argument tweak can preserve every one of them. Only the
// digest covers the whole file.
//
// The digest is a REGRESSION control, not an authenticity control. It proves the profile has
// not changed since it was reviewed; it proves nothing against an actor who can edit both the
// profile and this constant. Nothing here is self-authenticating.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The exact shape the derived profile must have. */
const EXPECTED = {
  /** SHA-256 of the reviewed profile bytes. Update only alongside a re-review. */
  sha256: "5e484ba0a57fb395761d0207a2d3175927f16696d32ff7d2a94c9f1ae22908c0",
  defaultAction: "SCMP_ACT_ERRNO",
  /** Upstream's EPERM default. Its earlier omission was an undocumented delta. */
  defaultErrnoRet: 1,
  architectures: ["SCMP_ARCH_X86_64"],
  syscallGroups: 29,
  unconditionallyAllowedNames: 370,
  /** Upstream's fourteen capability gates, by allowed-name count. None may be dropped. */
  capabilityGates: {
    CAP_BPF: 1,
    CAP_DAC_READ_SEARCH: 1,
    CAP_PERFMON: 1,
    CAP_SYSLOG: 1,
    CAP_SYS_ADMIN: 26,
    CAP_SYS_BOOT: 1,
    CAP_SYS_CHROOT: 1,
    CAP_SYS_MODULE: 3,
    CAP_SYS_NICE: 4,
    CAP_SYS_PACCT: 1,
    CAP_SYS_PTRACE: 6,
    CAP_SYS_RAWIO: 2,
    CAP_SYS_TIME: 4,
    CAP_SYS_TTY_CONFIG: 1,
  },
  /**
   * Syscalls that are both capability-gated and reachable without the capability. Upstream has
   * four (`ptrace` and the two `process_vm_*` calls behind a minimum-kernel rule, and `clone`
   * behind an argument-masked rule); the namespace relaxation adds `setns` and `unshare`.
   * `chroot`, `mount`, and the rest must never appear here.
   */
  gatedAndUnconditional: ["clone", "process_vm_readv", "process_vm_writev", "ptrace", "setns", "unshare"],
  /** Upstream's socket-domain restriction. Domain 38 is AF_ALG, 40 is AF_VSOCK. */
  socketDomainRules: [
    ["SCMP_CMP_LT", 38],
    ["SCMP_CMP_EQ", 39],
    ["SCMP_CMP_GT", 40],
  ],
  namespaceGrant: ["clone", "setns", "unshare"],
  chrootGate: ["CAP_SYS_CHROOT"],
  deniedEverywhere: ["socketcall"],
  /** Upstream's clone3 rule verbatim: ENOSYS (38) so glibc falls back to clone. */
  clone3Rule: {
    names: ["clone3"],
    action: "SCMP_ACT_ERRNO",
    errnoRet: 38,
    excludes: { caps: ["CAP_SYS_ADMIN"] },
  },
};

const rawProfile = readFileSync(fileURLToPath(new URL("../docker/seccomp-profile.json", import.meta.url)));
const profile = JSON.parse(rawProfile.toString("utf8"));

const failures = [];
const fail = (message) => failures.push(message);
const equal = (actual, expected) => JSON.stringify(actual) === JSON.stringify(expected);

const allowRules = profile.syscalls.filter((group) => group.action === "SCMP_ACT_ALLOW");
const unconditional = allowRules.filter((group) => group.includes?.caps === undefined);
const unconditionalNames = new Set(unconditional.flatMap((group) => group.names));
const gatedRules = profile.syscalls.filter((group) => group.includes?.caps !== undefined);
const gatesOf = (name) =>
  gatedRules.filter((group) => group.names.includes(name)).flatMap((group) => group.includes.caps);

// The complete gate: every byte, including the ones no projection below looks at.
const actualDigest = createHash("sha256").update(rawProfile).digest("hex");
if (actualDigest !== EXPECTED.sha256) {
  fail(`profile bytes changed: expected sha256 ${EXPECTED.sha256}, found ${actualDigest}`);
}

if (profile.defaultAction !== EXPECTED.defaultAction) {
  fail(`defaultAction must be ${EXPECTED.defaultAction}, found ${profile.defaultAction}`);
}
if (profile.defaultErrnoRet !== EXPECTED.defaultErrnoRet) {
  fail(`defaultErrnoRet must be ${EXPECTED.defaultErrnoRet} (upstream EPERM), found ${profile.defaultErrnoRet}`);
}

// Scoped to the one architecture the pinned image and CI actually run on. A profile carrying
// architectures we cannot test would be a claim, not a control.
if (!equal(profile.architectures, EXPECTED.architectures)) {
  fail(`architectures must be exactly ${JSON.stringify(EXPECTED.architectures)}, found ${JSON.stringify(profile.architectures)}`);
}
if (profile.archMap !== undefined) {
  fail("archMap reintroduces architectures beyond SCMP_ARCH_X86_64");
}

if (profile.syscalls.length !== EXPECTED.syscallGroups) {
  fail(`expected ${EXPECTED.syscallGroups} syscall groups, found ${profile.syscalls.length}`);
}
if (unconditionalNames.size !== EXPECTED.unconditionallyAllowedNames) {
  fail(
    `expected ${EXPECTED.unconditionallyAllowedNames} unconditionally allowed syscalls, found ${unconditionalNames.size}`,
  );
}

// Every upstream capability gate must survive, with its own syscalls. Dropping one does not
// harden the profile: it silently removes behaviour the runtime's default capability set
// depends on.
const actualGates = {};
for (const group of gatedRules) {
  for (const capability of group.includes.caps) {
    actualGates[capability] = (actualGates[capability] ?? 0) + group.names.length;
  }
}
const sortKeys = (object) => Object.fromEntries(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : 1)));
if (!equal(sortKeys(actualGates), sortKeys(EXPECTED.capabilityGates))) {
  fail(`capability gates drifted from the upstream baseline: ${JSON.stringify(sortKeys(actualGates))}`);
}

// chroot specifically: gated exactly as upstream gates it, and never unconditional.
if (!equal(gatesOf("chroot"), EXPECTED.chrootGate)) {
  fail(`chroot must be gated exactly by ${JSON.stringify(EXPECTED.chrootGate)}, found ${JSON.stringify(gatesOf("chroot"))}`);
}
if (unconditionalNames.has("chroot")) {
  fail("chroot is allowed unconditionally — a gated baseline rule is not an unconditional allow");
}

const gatedAndUnconditional = [...new Set(gatedRules.flatMap((group) => group.names))]
  .filter((name) => unconditionalNames.has(name))
  .sort();
if (!equal(gatedAndUnconditional, EXPECTED.gatedAndUnconditional)) {
  fail(
    `syscalls reachable without their capability drifted: expected ${JSON.stringify(EXPECTED.gatedAndUnconditional)}, found ${JSON.stringify(gatedAndUnconditional)}`,
  );
}

// AF_ALG is domain 38. Upstream reaches its denial by allowing only domains < 38, == 39 and
// > 40; any other rule shape could admit the kernel crypto API to a compromised browser.
const socketRules = allowRules.filter((group) => group.names.includes("socket"));
const socketShape = socketRules.map((group) =>
  group.names.length === 1 && group.args?.length === 1 && group.args[0].index === 0
    ? [group.args[0].op, group.args[0].value]
    : ["UNRESTRICTED", group.names.join("+")],
);
if (!equal(socketShape, EXPECTED.socketDomainRules)) {
  fail(`socket domain rules drifted: expected ${JSON.stringify(EXPECTED.socketDomainRules)}, found ${JSON.stringify(socketShape)}`);
}

// socketcall is the i386 socket multiplexer, deleted so no 32-bit compat path reaches socket
// domains through it.
for (const name of EXPECTED.deniedEverywhere) {
  if (allowRules.some((group) => group.names.includes(name))) {
    fail(`${name} is allowed — it must stay denied by defaultAction`);
  }
}

// clone3 must keep upstream's ENOSYS answer; an EPERM here stops glibc falling back to clone.
const clone3Rule = profile.syscalls.find(
  (group) => group.names.includes("clone3") && group.action !== "SCMP_ACT_ALLOW",
);
if (!equal(clone3Rule, EXPECTED.clone3Rule)) {
  fail(`clone3 rule drifted: expected ${JSON.stringify(EXPECTED.clone3Rule)}, found ${JSON.stringify(clone3Rule)}`);
}

// The single relaxation beyond upstream: one unconditional rule, exactly these three names.
const namespaceRules = unconditional.filter((group) =>
  group.names.some((name) => EXPECTED.namespaceGrant.includes(name)) && group.args === undefined,
);
if (namespaceRules.length !== 1 || !equal([...namespaceRules[0].names].sort(), [...EXPECTED.namespaceGrant].sort())) {
  fail(
    `expected exactly one unconditional rule granting ${JSON.stringify(EXPECTED.namespaceGrant)}, found ${JSON.stringify(namespaceRules.map((group) => group.names))}`,
  );
}

if (failures.length > 0) {
  for (const message of failures) console.error(`FAIL ${message}`);
  process.exit(1);
}
console.log(
  `seccomp profile byte-identical to the reviewed bytes (sha256 ${EXPECTED.sha256}): ` +
    `${EXPECTED.syscallGroups} groups, ${EXPECTED.unconditionallyAllowedNames} unconditional syscalls, ` +
    `${Object.keys(EXPECTED.capabilityGates).length} upstream capability gates intact ` +
    `(chroot under CAP_SYS_CHROOT), socketcall and AF_ALG denied, x86_64 only`,
);
