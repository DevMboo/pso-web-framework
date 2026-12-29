// FEI and MEI test harnesses, framework-neutral. They use the REAL PSO frontend code:
//   createTestContext   the frozen context of buildContext(), with the real API client on a fake backend (no network)
//   mountMeiForTest     a microfrontend through the lifecycle contract (mount -> update -> unmount), the way any shell hosts it
//   createTestFeiRuntime the shell runtime (routes, scopes, middlewares, navigation gate) signed in with a test identity
import type { FrontendFramework, FrontendRoute, MeiLocation, MeiModuleExport, MeiMountHandle, NotifyOptions, PsoContext } from "@pso/frontend";
import { buildContext, createApiClient, createFeiRuntime, mountMei, type FeiRuntime } from "@pso/frontend-client";
import { PsoAssertionError } from "./assert.ts";
import { FakeChannels } from "./channels.ts";
import { diffValues } from "./diff.ts";
import { TestIssuer, type TestIdentity } from "./security.ts";

const ORIGIN = "http://localhost";

/** A fetch implementation for the PSO API client: answers what the test declared, records every request, refuses the rest. */
export class FakeBackend {
  readonly requests: Array<{ method: string; path: string; query: Record<string, string>; body?: unknown; headers: Record<string, string> }> = [];
  private readonly routes: Array<{ method: string; path: RegExp; status: number; body?: unknown; headers?: Record<string, string> }> = [];
  on(method: string, path: string, status: number, body?: unknown, headers?: Record<string, string>): this {
    const re = new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/:[A-Za-z_]\w*/g, "[^/]+")}$`);
    this.routes.push({ method: method.toUpperCase(), path: re, status, ...(body !== undefined ? { body } : {}), ...(headers ? { headers } : {}) });
    return this;
  }
  /** an RFC 9457 problem answer, as the orchestrator writes it */
  problem(method: string, path: string, status: number, problem: { title: string; code?: string; detail?: string; type?: string }): this {
    return this.on(method, path, status, { type: problem.type ?? "about:blank", status, ...problem }, { "content-type": "application/problem+json" });
  }
  readonly fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url, ORIGIN);
    const method = (init.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init.headers ?? {}).forEach((v, k) => { headers[k] = v; });
    let body: unknown;
    if (typeof init.body === "string") { try { body = JSON.parse(init.body); } catch { body = init.body; } }
    this.requests.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), ...(body !== undefined ? { body } : {}), headers });
    const r = this.routes.find((x) => x.method === method && x.path.test(url.pathname));
    if (!r) return new Response(JSON.stringify({ type: "about:blank", title: "No answer declared in the test", status: 501, detail: `${method} ${url.pathname}` }), { status: 501, headers: { "content-type": "application/problem+json" } });
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json", ...(r.headers ?? {}) } });
  };
  assertRequested(method: string, path: string, body?: unknown): void {
    const hit = this.requests.find((q) => q.method === method.toUpperCase() && q.path === path);
    if (!hit) throw new PsoAssertionError({ message: `expected a request ${method.toUpperCase()} ${path}`, expected: `${method.toUpperCase()} ${path}`, actual: this.requests.map((q) => `${q.method} ${q.path}`), operator: "requested", stackStart: this.assertRequested });
    if (body !== undefined) { const d = diffValues(body, hit.body); if (d.length) throw new PsoAssertionError({ message: `the body of ${method.toUpperCase()} ${path} is not the expected one`, expected: body, actual: hit.body, differences: d, operator: "requested" }); }
  }
}

export interface TestContextOptions {
  user?: { id: string; name?: string; email?: string; roles?: string[] } | null;
  scopes?: string[];
  tenant?: { id: string; name?: string } | null;
  locale?: string;
  theme?: "light" | "dark";
  values?: Record<string, unknown>;
  backend?: FakeBackend;
  channels?: FakeChannels;
  apiBasePath?: string;
}

export interface TestContext {
  context: PsoContext;
  backend: FakeBackend;
  channels: FakeChannels;
  notifications: Array<{ message: string; options?: NotifyOptions }>;
  navigations: Array<{ to: string; replace?: boolean }>;
}

/** The context a microfrontend receives, built by the real buildContext(); everything it talks to is recorded. */
export function createTestContext(o: TestContextOptions = {}): TestContext {
  const backend = o.backend ?? new FakeBackend(), channels = o.channels ?? new FakeChannels();
  const notifications: TestContext["notifications"] = [], navigations: TestContext["navigations"] = [];
  const user = o.user === undefined ? { id: "test-user", name: "Test User", roles: [] as string[] } : o.user;
  const api = createApiClient({ basePath: o.apiBasePath ?? "/api", origin: ORIGIN, fetch: backend.fetch as typeof fetch });
  const context = buildContext({
    session: { status: user ? "signed-in" : "signed-out", user: user ? { ...user, roles: user.roles ?? [] } : undefined, scopes: o.scopes ?? [], tenant: o.tenant ?? undefined } as never,
    api, channels, notifications: { notify: (message: string, options?: NotifyOptions) => { notifications.push({ message, ...(options ? { options } : {}) }); } },
    navigate: (to: string, opts?: { replace?: boolean }) => { navigations.push({ to, ...(opts?.replace !== undefined ? { replace: opts.replace } : {}) }); },
    locale: o.locale ?? "en", theme: o.theme ?? "light", correlationId: "test-correlation-id", values: o.values ?? {},
  });
  return { context, backend, channels, notifications, navigations };
}

export interface MountedMei {
  element: HTMLElement;
  handle: MeiMountHandle;
  test: TestContext;
  /** navigates the host to an application path (as the shell router would) and updates the microfrontend */
  go(path: string): void;
  unmount(): Promise<void>;
}

const locationOf = (path: string): MeiLocation => { const u = new URL(path, ORIGIN); return { pathname: u.pathname, search: u.search, hash: u.hash } as MeiLocation; };

/**
 * Mounts a microfrontend module (the default export of its mei entry) through the lifecycle contract, in a container of the test
 * document (import "@pso/testing/dom" first). The handle is the one a real shell holds; unmount() must leave nothing behind.
 */
export async function mountMeiForTest(mod: MeiModuleExport, o: { mountPath?: string; path?: string; basePath?: string } & TestContextOptions = {}): Promise<MountedMei> {
  if (typeof document === "undefined") throw new Error('mountMeiForTest needs a document: import "@pso/testing/dom" before the component');
  const test = createTestContext(o);
  const mountPath = o.mountPath ?? "/", basePath = o.basePath ?? "/";
  const element = document.createElement("div"); element.setAttribute("data-pso-test-host", mod.name); document.body.appendChild(element);
  const props = (path: string) => ({ context: test.context, mountPath, basePath, location: locationOf(path), navigate: (to: string, opts?: { replace?: boolean }) => { test.navigations.push({ to, ...(opts?.replace !== undefined ? { replace: opts.replace } : {}) }); m.go(to); }, reportError: (e: unknown) => { throw e; } });
  const handle = await mountMei(mod, element, props(o.path ?? mountPath) as never);
  const m: MountedMei = {
    element, handle, test,
    go(path) { handle.update(props(path) as never); },
    async unmount() { await handle.unmount(); element.remove(); },
  };
  return m;
}

/** A shell runtime for tests: the FEI's real routes, scopes, middlewares and navigation gate, signed in as the test identity (or not). */
export async function createTestFeiRuntime(o: { fei: Parameters<typeof createFeiRuntime>[0]["fei"]; framework: FrontendFramework; routes?: FrontendRoute[]; customMiddlewares?: Parameters<typeof createFeiRuntime>[0]["customMiddlewares"]; identity?: TestIdentity | null; backend?: FakeBackend; basePath?: string; remotes?: Record<string, MeiModuleExport> }): Promise<{ runtime: FeiRuntime; backend: FakeBackend; issuer: TestIssuer }> {
  const backend = o.backend ?? new FakeBackend(), issuer = new TestIssuer();
  const runtime = await createFeiRuntime({
    fei: o.fei, framework: o.framework, ...(o.routes ? { routes: o.routes } : {}), ...(o.customMiddlewares ? { customMiddlewares: o.customMiddlewares } : {}), basePath: o.basePath ?? "/", devBuild: true, allowDevToken: true, fetch: backend.fetch as typeof fetch,
    runtimeConfig: { schema: 1, fei: o.fei.name, mode: "development", orchestrator: { basePath: "/api" }, remotes: Object.fromEntries(Object.keys(o.remotes ?? {}).map((n) => [n, { devEntry: `${ORIGIN}/__pso_test__/${n}/remoteEntry.js` }])), auth: { kind: "dev-token" } },
    // microfrontends come from the test (`remotes`), never from the network: the module federation runtime is replaced by an in-memory one
    federation: {
      registerRemotes() { /* nothing to fetch */ },
      async loadRemote<T>(id: string): Promise<T | null | undefined> { const name = id.split("/")[0]!; const m = o.remotes?.[name]; if (!m) throw new Error(`the test declared no microfrontend "${name}" (createTestFeiRuntime({ remotes }))`); return { default: m } as T; },
    },
  });
  if (!runtime) throw new Error("the FEI runtime did not start (see the FEI declaration)");
  if (o.identity !== null) runtime.auth.signInWithToken(issuer.token(o.identity ?? { sub: "test-user", scopes: [] }));
  return { runtime, backend, issuer };
}

/**
 * Waits until the condition holds (rendering and data loading are asynchronous in every framework), or fails with what was last seen.
 * The condition may return a value (it is returned) or throw (the last error is reported).
 */
export async function waitFor<T>(condition: () => T | Promise<T>, o: { timeoutMs?: number; intervalMs?: number; message?: string } = {}): Promise<Exclude<T, false | null | undefined>> {
  const end = Date.now() + (o.timeoutMs ?? 3000);
  let last: unknown;
  for (;;) {
    try { const v = await condition(); if (v !== false && v !== undefined && v !== null) return v as Exclude<T, false | null | undefined>; last = v; } catch (e) { last = e; }
    if (Date.now() > end) throw new PsoAssertionError({ message: o.message ?? `the condition was not met within ${o.timeoutMs ?? 3000} ms`, expected: "the condition to hold", actual: last instanceof Error ? `${last.name}: ${last.message}` : last, operator: "waitFor", code: "PSO_TEST_TIMEOUT" });
    await new Promise((r) => setTimeout(r, o.intervalMs ?? 20));
  }
}

/** The visible text of an element, whitespace collapsed (what a person reads). */
export const textOf = (el: Element): string => (el.textContent ?? "").replace(/\s+/g, " ").trim();
