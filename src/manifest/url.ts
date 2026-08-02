/**
 * The URL boundary — plan §7.1a. One canonical rule for every path-bearing manifest field and
 * for the runtime `--base-url`.
 *
 * Both halves are required. The lexical grammar catches what the URL parser would silently
 * normalize (`new URL("//external.example/x", base)` resolves to another origin; `/a\b` becomes
 * `/a/b`; `/a/%2e%2e/b` collapses to `/b`), and the post-resolution origin assertion catches
 * anything the grammar missed.
 *
 * Scope, stated exactly (s4-6): these rules govern WebRubric's own single parse-and-resolve
 * boundary and reject only *direct* encodings. `/a/%252e%252e/b` passes the literal check and one
 * application-side decode yields `%2e%2e`. That does not escape the origin boundary, but later
 * application or server decoding is outside this guarantee.
 */

const SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.\-]*:/;
/** Directly percent-encoded slash, backslash, NUL, or dot — rejected literally, before decoding. */
const ENCODED_SEPARATOR = /%(?:2[FfEe]|5[Cc]|00)/;

/** True when `path` satisfies the bounded-path grammar in full. */
export function isBoundedPath(path: string): boolean {
  if (!path.startsWith("/")) return false;
  if (path.startsWith("//")) return false;
  if (SCHEME_PREFIX.test(path)) return false;
  if (/[\\?#@]/.test(path)) return false;
  if (path.includes("\u0000")) return false;
  // Every C0 control, space, and DEL — this subsumes the NUL check above. The URL parser strips
  // or normalizes these, and a leading tab, LF, or CR turns `/<ctl>/external.example/x` into a
  // *different origin*, reproduced against Node 24. Rejecting them lexically is what makes the
  // grammar half of the boundary real; `%20` remains available for a literal space.
  for (let index = 0; index < path.length; index += 1) {
    const code = path.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  if (ENCODED_SEPARATOR.test(path)) return false;
  for (const component of path.slice(1).split("/")) {
    if (component === "." || component === "..") return false;
  }
  return true;
}

/**
 * Validates `--base-url`: it must be an origin. Anything else — userinfo, a query, a fragment, a
 * non-root path, a non-HTTP scheme — is a usage error.
 */
export function parseBaseUrl(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.search !== "" || url.hash !== "") return null;
  if (url.pathname !== "/") return null;
  return url;
}

/**
 * Resolves a bounded path against a validated base and asserts the result stays on the base
 * origin. S1 performs this validation only; no request is issued and no page is navigated.
 */
export function resolveSameOrigin(baseUrl: URL, path: string): URL | null {
  if (!isBoundedPath(path)) return null;
  let resolved: URL;
  try {
    resolved = new URL(path, baseUrl);
  } catch {
    return null;
  }
  return resolved.origin === baseUrl.origin ? resolved : null;
}
