// The static-site fixture — a disposable, test-local application under test.
//
// It serves a handful of pages, a readiness endpoint, and a prepared-state endpoint whose
// projected counters can be mutated by a journey. Nothing here is production code: it exists so
// S2's browser acceptance tests have a real origin to navigate, with real redirects and real
// state, without reaching any external network.
//
// Started by the browser suite and by `npm run fixture:static-site` for manual inspection.

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PUBLIC = new URL("./public/", import.meta.url);

/** Disposable, run-owned state. Only these counters are projected by the manifest's pointers. */
const state = { catalogue: { itemCount: 12 }, orders: { count: 3 } };

/** The session the form sign-in establishes and a stored storage state replays. */
const SESSION = { name: "wr_session", value: "wr-session-token-for-tests" };

const page = (name) => readFileSync(fileURLToPath(new URL(name, PUBLIC)));

const ROUTES = {
  "/": "index.html",
  "/catalogue": "catalogue.html",
  "/sign-in": "sign-in.html",
  "/dashboard": "dashboard.html",
  "/signed-out": "signed-out.html",
  "/checkout": "checkout.html",
  "/returns": "returns.html",
};

export function startStaticSite({ port = 0, host = "127.0.0.1" } = {}) {
  // Observation counters. Deliberately NOT part of `/api/benchmark-state`: they record what the
  // tool did, so projecting them would make the prepared-state digest depend on the act of
  // measuring it.
  const observed = { formSignIns: 0, authenticatedLoads: 0 };

  // Where `/leave` redirects. Set by a test to a *second* fixture origin, so a page navigation
  // can be driven off-origin without any external network.
  let externalOrigin = null;

  const signedIn = (request) => (request.headers.cookie ?? "").includes(`${SESSION.name}=${SESSION.value}`);

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://placeholder");
    const path = url.pathname;

    if (path === "/healthz") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("ready");
      return;
    }

    if (path === "/api/benchmark-state") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(state));
      return;
    }

    // Form sign-in. Credentials arrive in the body, never the URL, and the session is a cookie —
    // which is what makes "was auth performed in *this* context?" observable at all.
    if (path === "/sign-in" && request.method === "POST") {
      request.resume();
      request.on("end", () => {
        observed.formSignIns += 1;
        response.writeHead(302, {
          location: "/dashboard",
          "set-cookie": `${SESSION.name}=${SESSION.value}; Path=/; HttpOnly; SameSite=Lax`,
        });
        response.end();
      });
      return;
    }

    // The authenticated area. Both variants return 200: an unauthenticated context must fail on
    // the *assertion*, not on a status code, so the failure proves the auth state was missing
    // rather than that the route was unreachable.
    if (path === "/dashboard") {
      const authenticated = signedIn(request);
      if (authenticated) observed.authenticatedLoads += 1;
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(page(authenticated ? "dashboard.html" : "signed-out.html"));
      return;
    }

    // A page navigation that leaves the base origin, pointed at a second local fixture.
    if (path === "/leave") {
      response.writeHead(302, { location: `${externalOrigin ?? "http://127.0.0.1:1"}/` });
      response.end();
      return;
    }

    // A same-origin redirect, so the redirect-chain inspection has a real chain to walk.
    if (path === "/catalogue/") {
      response.writeHead(302, { location: "/catalogue" });
      response.end();
      return;
    }

    // Mutates projected state and lands the browser back on the *sign-in page*, so a form-auth
    // sequence can begin here, still complete every one of its remaining steps, and only then be
    // caught by the post-auth probe. A mutating route that redirected anywhere else would make
    // auth fail on a missing control instead — which is a different finding entirely.
    if (path === "/mutate-then-sign-in") {
      state.orders.count += 1;
      response.writeHead(302, { location: "/sign-in" });
      response.end();
      return;
    }

    // The one mutating route: placing an order changes projected state on purpose.
    if (path === "/place-order") {
      state.orders.count += 1;
      response.writeHead(302, { location: "/checkout" });
      response.end();
      return;
    }

    const file = ROUTES[path];
    if (file === undefined) {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(page(file));
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const { port: bound } = server.address();
      resolve({
        origin: `http://${host}:${bound}`,
        /** Lets a test drive an undeclared mutation without a browser. */
        mutateProjectedState: () => {
          state.orders.count += 1;
        },
        sessionCookie: () => ({ ...SESSION }),
        /** What the tool did, as counted by the application: the per-context auth evidence. */
        observations: () => ({ ...observed }),
        setExternalOrigin: (origin) => {
          externalOrigin = origin;
        },
        resetState: () => {
          state.catalogue.itemCount = 12;
          state.orders.count = 3;
          observed.formSignIns = 0;
          observed.authenticatedLoads = 0;
        },
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const site = await startStaticSite({ port: Number(process.env.PORT ?? 0) });
  process.stdout.write(`${site.origin}\n`);
}
