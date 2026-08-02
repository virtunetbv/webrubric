/** Types for the static-site fixture server, which is plain ESM JavaScript. */
export interface StaticSite {
  readonly origin: string;
  mutateProjectedState(): void;
  /** The session cookie the form sign-in sets, for building a stored storage state. */
  sessionCookie(): { name: string; value: string };
  /** Counts of what the tool did, as observed by the application. */
  observations(): { formSignIns: number; authenticatedLoads: number };
  /** Points `/leave` at a second local origin so a page can be driven off-origin. */
  setExternalOrigin(origin: string): void;
  resetState(): void;
  close(): Promise<void>;
}
export function startStaticSite(options?: { port?: number; host?: string }): Promise<StaticSite>;
