import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fixtureManifest, mutatingAuthManifest } from "./browser/support.js";

/**
 * The static-site fixture, exercised over plain HTTP.
 *
 * The browser suite can only run in the hardened image, so a fixture defect costs a full remote
 * round trip to discover. Everything about that fixture which is decidable without a browser is
 * therefore decided here.
 *
 * This exists because of a real defect: a form-auth entry route redirected to a page that had no
 * Password control, so auth timed out and reported `AUTH_FAILED` instead of reaching the
 * post-auth probe the case was written to exercise. The browser never had to be involved to
 * catch that — the landing document either contains the controls the later steps name, or it
 * does not.
 */

let site: {
  origin: string;
  sessionCookie: () => { name: string; value: string };
  observations: () => { formSignIns: number; authenticatedLoads: number };
  setExternalOrigin: (origin: string) => void;
  resetState: () => void;
  close: () => Promise<void>;
};

beforeAll(async () => {
  const { startStaticSite } = await import("../fixtures/apps/static-site/server.mjs");
  site = await startStaticSite();
});

afterAll(async () => {
  await site?.close();
});

const projected = async (): Promise<{ catalogue: { itemCount: number }; orders: { count: number } }> =>
  (await (await fetch(`${site.origin}/api/benchmark-state`)).json()) as {
    catalogue: { itemCount: number };
    orders: { count: number };
  };

/** The label texts and button names an auth step sequence targets, after the opening `goto`. */
function controlsNamedBy(steps: readonly unknown[]): string[] {
  const named: string[] = [];
  for (const step of steps) {
    const { kind, locator } = step as { kind: string; locator?: Record<string, string> };
    if (kind === "goto" || locator === undefined) continue;
    if (locator["strategy"] === "label") named.push(locator["text"] as string);
    if (locator["strategy"] === "role") named.push(locator["name"] as string);
  }
  return named;
}

describe("the mutating auth entry route", () => {
  it("moves projected state and returns the browser to the sign-in page", async () => {
    site.resetState();
    const before = await projected();

    const response = await fetch(`${site.origin}/mutate-then-sign-in`, { redirect: "manual" });
    expect(response.status).toBe(302);
    // Back to the ordinary sign-in page, so the remaining auth steps still find their controls.
    expect(response.headers.get("location")).toBe("/sign-in");

    const after = await projected();
    expect(after.orders.count).toBe(before.orders.count + 1);
  });
});

describe("every form-auth sequence can actually complete against the fixture", () => {
  const digest = `sha256:${"a".repeat(64)}`;

  it.each([
    ["fixtureManifest", fixtureManifest(digest)],
    ["mutatingAuthManifest", mutatingAuthManifest(digest)],
  ])("%s lands on a document carrying every control its later steps name", async (_label, manifest) => {
    const auth = manifest["auth"] as { mode: string; steps: readonly { kind: string; path?: string }[] };
    expect(auth.mode).toBe("form");

    const first = auth.steps[0];
    expect(first?.kind).toBe("goto");

    // Follow the entry navigation exactly as the browser would, redirects included.
    const landing = await fetch(`${site.origin}${first?.path}`);
    expect(landing.ok).toBe(true);
    const document = await landing.text();

    const named = controlsNamedBy(auth.steps);
    expect(named.length).toBeGreaterThan(0);
    for (const control of named) {
      // A control the landing document does not carry would strand its step until the auth
      // timeout and be reported as `AUTH_FAILED`, whatever the case was written to prove.
      expect(document, `landing document must carry the "${control}" control`).toContain(control);
    }
  });

  it("completes a sign-in and hands back an authenticated session", async () => {
    site.resetState();
    const submitted = await fetch(`${site.origin}/sign-in`, {
      method: "POST",
      body: "email=someone%40example.test&password=correct-horse-battery-staple",
      redirect: "manual",
    });
    expect(submitted.status).toBe(302);
    expect(submitted.headers.get("location")).toBe("/dashboard");
    expect(site.observations().formSignIns).toBe(1);

    const { name, value } = site.sessionCookie();
    const authenticated = await (
      await fetch(`${site.origin}/dashboard`, { headers: { cookie: `${name}=${value}` } })
    ).text();
    const anonymous = await (await fetch(`${site.origin}/dashboard`)).text();

    // Both are 200: an unauthenticated context must fail its assertion, not the navigation.
    expect(authenticated).toContain("signed-in");
    expect(anonymous).toContain("signed-out");
    expect(site.observations().authenticatedLoads).toBe(1);
  });
});
