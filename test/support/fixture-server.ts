import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A disposable, test-local HTTP fixture server. It is the target for the tool-issued readiness
 * and prepared-state probes, which are plain `fetch` calls — no browser is involved, so these
 * contracts are exercisable under pinned Node 24 without the hardened browser runtime.
 */

export type Handler = (request: IncomingMessage, response: ServerResponse) => void;

export interface Fixture {
  readonly origin: string;
  readonly url: URL;
  /** Requests observed, by path — lets a test assert polling actually happened. */
  readonly hits: string[];
  close(): Promise<void>;
}

export async function startFixture(handler: Handler): Promise<Fixture> {
  const hits: string[] = [];
  const server: Server = createServer((request, response) => {
    hits.push(request.url ?? "");
    handler(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  let closed = false;
  return {
    origin,
    url: new URL(`${origin}/`),
    hits,
    // Idempotent: a test may close explicitly and `afterEach` closes again.
    close: () =>
      closed
        ? Promise.resolve()
        : new Promise<void>((resolve, reject) => {
            closed = true;
            server.close((error) => (error ? reject(error) : resolve()));
          }),
  };
}

/** Serves one JSON body at the probe path and 200 at the readiness path. */
export function jsonState(body: string, options: { readinessStatus?: number } = {}): Handler {
  return (request, response) => {
    if (request.url === "/api/benchmark-state") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(body);
      return;
    }
    response.writeHead(options.readinessStatus ?? 200, { "content-type": "text/plain" });
    response.end("ok");
  };
}
