/**
 * `doctor` decides whether the runtime preconditions the scored lane depends on actually
 * hold (plan §12.1, §18 S0, §20). It is a pure function of an observed environment so that
 * every verdict is reproducible and testable without a container.
 *
 * Every check fails closed: an unobservable precondition is a failed precondition, never an
 * assumed one.
 */

/**
 * Outcome of attempting the user-namespace operation Chromium's sandbox performs.
 * `unavailable` means the attempt could not be made at all, which is a failure, not a pass.
 */
export type UserNamespaceProbe = "allowed" | "denied" | "unavailable";

/**
 * Outcome of attempting `socket(AF_ALG, SOCK_SEQPACKET, 0)`. The polarity is the opposite of
 * the namespace probe: the required profile *denies* the kernel crypto API. `unavailable`
 * covers a missing interpreter, a timeout, a signal, or any errno other than EPERM/EACCES —
 * anything that is not a controlled proof of denial.
 */
export type AfAlgProbe = "denied" | "allowed" | "unavailable";

export interface DoctorEnvironment {
  /** Version of the `playwright` package actually resolved in this installation. */
  readonly packagePlaywrightVersion: string | null;
  /** Version recorded in the image's own filesystem metadata by the pinned build. */
  readonly imagePlaywrightVersion: string | null;
  /** Effective user id, or null where the platform exposes none. */
  readonly uid: number | null;
  /** `/proc/self/status` `Seccomp:` mode — 0 disabled, 1 strict, 2 filter. */
  readonly seccompMode: number | null;
  readonly userNamespaceProbe: UserNamespaceProbe;
  readonly afAlgProbe: AfAlgProbe;
}

export type DoctorCheckId =
  | "playwright-version"
  | "non-root-user"
  | "seccomp-filter"
  | "namespace-policy"
  | "af-alg-policy";

export interface DoctorCheck {
  readonly id: DoctorCheckId;
  readonly ok: boolean;
  /** Fixed vocabulary plus WebRubric's own version strings — never application-supplied text. */
  readonly detail: string;
}

export interface DoctorReport {
  readonly checks: readonly DoctorCheck[];
  readonly exitCode: 0 | 3;
}

function playwrightVersionCheck(environment: DoctorEnvironment): DoctorCheck {
  const packageVersion = environment.packagePlaywrightVersion;
  const imageVersion = environment.imagePlaywrightVersion;
  if (packageVersion === null) {
    return { id: "playwright-version", ok: false, detail: "package version unresolved" };
  }
  if (imageVersion === null) {
    return {
      id: "playwright-version",
      ok: false,
      detail: `image metadata absent, package ${packageVersion}`,
    };
  }
  // Playwright cannot locate browser executables when the two differ, so equality is a
  // precondition asserted at runtime rather than a configuration promise (§5, §20).
  return {
    id: "playwright-version",
    ok: packageVersion === imageVersion,
    detail: `package ${packageVersion}, image ${imageVersion}`,
  };
}

function nonRootCheck(environment: DoctorEnvironment): DoctorCheck {
  const uid = environment.uid;
  if (uid === null) {
    return { id: "non-root-user", ok: false, detail: "uid unobservable" };
  }
  // The image runs as root by default, which disables the Chromium sandbox against an
  // untrusted application (§5, B2).
  return { id: "non-root-user", ok: uid !== 0, detail: `uid ${uid}` };
}

function seccompCheck(environment: DoctorEnvironment): DoctorCheck {
  const mode = environment.seccompMode;
  if (mode === null) {
    return { id: "seccomp-filter", ok: false, detail: "seccomp mode unobservable" };
  }
  // Mode 2 is a loaded filter. Mode 0 is no profile; mode 1 is strict mode, under which the
  // browser cannot run at all. Which filter it is, is the next check's job.
  return { id: "seccomp-filter", ok: mode === 2, detail: `seccomp mode ${mode}` };
}

function namespacePolicyCheck(environment: DoctorEnvironment): DoctorCheck {
  // A loaded filter proves nothing about policy on its own. Docker's default profile denies
  // the user-namespace operation Chromium's sandbox performs, so observing it succeed rules
  // that default out. An attempt that cannot be made is a failure.
  const probe = environment.userNamespaceProbe;
  return {
    id: "namespace-policy",
    ok: probe === "allowed",
    detail: `user namespace ${probe}`,
  };
}

function afAlgPolicyCheck(environment: DoctorEnvironment): DoctorCheck {
  // The namespace observation alone is not sufficient: Podman 4.9.3's default profile permits
  // user namespaces, since rootless containers need them, and was observed passing that check
  // with no profile supplied. The required profile denies the kernel crypto API, which those
  // permissive defaults allow, so this observation is what rules them out. Only a controlled
  // EPERM/EACCES counts as denial.
  const probe = environment.afAlgProbe;
  return {
    id: "af-alg-policy",
    ok: probe === "denied",
    detail: `AF_ALG socket ${probe}`,
  };
}

export function evaluateDoctor(environment: DoctorEnvironment): DoctorReport {
  const checks: readonly DoctorCheck[] = [
    playwrightVersionCheck(environment),
    nonRootCheck(environment),
    seccompCheck(environment),
    namespacePolicyCheck(environment),
    afAlgPolicyCheck(environment),
  ];
  return { checks, exitCode: checks.every((check) => check.ok) ? 0 : 3 };
}

export function formatDoctorReport(report: DoctorReport): string {
  return report.checks.map((check) => `${check.ok ? "PASS" : "FAIL"} ${check.id}: ${check.detail}`).join("\n");
}
