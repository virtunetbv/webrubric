/**
 * Secret scrubbing — plan §14.1's **secondary** control.
 *
 * The primary control is boundary translation: `src/run/` converts every exception into a fixed
 * code, so raw app text never reaches a formatter in the first place. This is the backstop, not
 * a substitute for it.
 *
 * Exact-substring replacement of every declared secret value with `[REDACTED]`, applied in
 * **decreasing length order** so a shorter secret cannot consume part of a longer one before the
 * longer match is tried. §7.2 requires each declared secret to be at least 8 characters, which
 * is what makes exact replacement safe rather than corrupting unrelated output.
 *
 * This is the single serialization/output choke point: every string is passed through here
 * before it is written or printed.
 */

export const REDACTED = "[REDACTED]";

export type Scrubber = (value: string) => string;

export function createScrubber(secrets: readonly string[]): Scrubber {
  const ordered = [...new Set(secrets.filter((secret) => secret !== ""))].sort(
    (a, b) => b.length - a.length,
  );
  if (ordered.length === 0) return (value) => value;
  return (value) => {
    let out = value;
    for (const secret of ordered) out = out.split(secret).join(REDACTED);
    return out;
  };
}

/**
 * Applies the scrubber to every string in a JSON-shaped value, keys included: an operator can
 * misplace a secret into a key as easily as into a value.
 */
export function scrubValue<T>(value: T, scrub: Scrubber): T {
  if (typeof value === "string") return scrub(value) as unknown as T;
  if (Array.isArray(value)) return value.map((entry) => scrubValue(entry, scrub)) as unknown as T;
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[scrub(key)] = scrubValue(entry, scrub);
    return out as unknown as T;
  }
  return value;
}
