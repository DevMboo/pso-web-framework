// PSO HTTP testing: a test double of the orchestrator's UpstreamClient (no network, real path building and real error type), response
// assertions, and RFC 9457 Problem Details assertions shared with the other PSO runtimes.
import { buildServicePath, UpstreamCallError, type UpstreamCallOptions, type UpstreamClient, type UpstreamProblem, type UpstreamResponse } from "@pso/http";
import { SecurityRuntime, type AuthResult } from "@pso/security";
import { assertMatches, PsoAssertionError } from "./assert.ts";
import { assertTestEnvironment, TestIssuer } from "./security.ts";
import { diffValues } from "./diff.ts";

export interface RecordedCall { service: string; method: string; path: string; query?: Record<string, unknown>; body?: unknown; headers?: Record<string, string> }
type Reply = { status: number; data?: unknown; headers?: Record<string, string> } | { problem: UpstreamProblem & { status: number }; kind?: "status" } | { kind: "timeout" | "unavailable" | "network"; message?: string };

/**
 * An UpstreamClient for unit tests: calls are recorded, answers are what the test declared (`on(...).reply(...)`), and an undeclared call
 * fails the test with the call it received. Paths are built by the real `buildServicePath`, so an unsafe path is refused exactly as in
 * production; failures are real `UpstreamCallError`s.
 */
export class FakeUpstreamClient {
  readonly calls: RecordedCall[] = [];
  private readonly routes: Array<{ service: string; method: string; path: RegExp; reply: Reply }> = [];

  on(service: string, method: string, path: string): { reply(status: number, data?: unknown, headers?: Record<string, string>): FakeUpstreamClient; problem(status: number, problem: Omit<UpstreamProblem, "status"> & Record<string, unknown>): FakeUpstreamClient; fail(kind: "timeout" | "unavailable" | "network", message?: string): FakeUpstreamClient } {
    const re = new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\:[A-Za-z_]\w*|:[A-Za-z_]\w*/g, "[^/]+")}(\\?.*)?$`);
    const add = (reply: Reply) => { this.routes.push({ service, method: method.toUpperCase(), path: re, reply }); return this; };
    return {
      reply: (status, data, headers) => add({ status, ...(data !== undefined ? { data } : {}), ...(headers ? { headers } : {}) }),
      problem: (status, problem) => add({ problem: { ...problem, status } as UpstreamProblem & { status: number } }),
      fail: (kind, message) => add({ kind, ...(message ? { message } : {}) }),
    };
  }

  async call<T = unknown>(service: string, path: string, o: UpstreamCallOptions = {}): Promise<UpstreamResponse<T>> {
    const method = (o.method ?? "GET").toUpperCase();
    const built = buildServicePath(service, path, o.params ?? {});
    this.calls.push({ service, method, path: built, ...(o.query ? { query: { ...o.query } } : {}), ...(o.body !== undefined ? { body: o.body } : {}), ...(o.headers ? { headers: { ...o.headers } } : {}) });
    const route = this.routes.find((r) => r.service === service && r.method === method && r.path.test(built));
    if (!route) throw new PsoAssertionError({ message: `unexpected upstream call ${method} ${service}${built}: no answer was declared with fake.on("${service}", "${method}", ...)`, expected: this.routes.map((r) => `${r.method} ${r.service}${r.path.source}`), actual: `${method} ${service}${built}`, operator: "upstream" });
    const r = route.reply;
    if ("kind" in r && !("problem" in r)) throw new UpstreamCallError(service, r.kind as never, r.message ?? `${service}: ${r.kind}`);
    if ("problem" in r) throw new UpstreamCallError(service, "status", `${service} answered ${r.problem.status}`, { status: r.problem.status, problem: r.problem });
    if (r.status >= 400) throw new UpstreamCallError(service, "status", `${service} answered ${r.status}`, { status: r.status });
    return { status: r.status, headers: r.headers ?? {}, data: r.data as T };
  }
  get<T = unknown>(service: string, path: string, o: Omit<UpstreamCallOptions, "method" | "body"> = {}) { return this.call<T>(service, path, { ...o, method: "GET" }).then((x) => x.data); }
  post<T = unknown>(service: string, path: string, body: unknown, o: Omit<UpstreamCallOptions, "method" | "body"> = {}) { return this.call<T>(service, path, { ...o, method: "POST", body }).then((x) => x.data); }
  put<T = unknown>(service: string, path: string, body: unknown, o: Omit<UpstreamCallOptions, "method" | "body"> = {}) { return this.call<T>(service, path, { ...o, method: "PUT", body }).then((x) => x.data); }
  patch<T = unknown>(service: string, path: string, body: unknown, o: Omit<UpstreamCallOptions, "method" | "body"> = {}) { return this.call<T>(service, path, { ...o, method: "PATCH", body }).then((x) => x.data); }
  delete<T = unknown>(service: string, path: string, o: Omit<UpstreamCallOptions, "method" | "body"> = {}) { return this.call<T>(service, path, { ...o, method: "DELETE" }).then((x) => x.data); }

  /** The fake, typed as the real client, for constructor injection. */
  asClient(): UpstreamClient { return this as unknown as UpstreamClient; }

  /** One call to `service` matched `method` and `path` (and the body, when given). Returns it. */
  assertCalled(service: string, method: string, path: string, body?: unknown): RecordedCall {
    const hit = this.calls.find((c) => c.service === service && c.method === method.toUpperCase() && c.path === path);
    if (!hit) throw new PsoAssertionError({ message: `expected a call ${method.toUpperCase()} ${service}${path}`, expected: `${method.toUpperCase()} ${service}${path}`, actual: this.calls.length ? this.calls.map((c) => `${c.method} ${c.service}${c.path}`) : "no upstream call", operator: "called", stackStart: this.assertCalled });
    if (body !== undefined) { const d = diffValues(body, hit.body); if (d.length) throw new PsoAssertionError({ message: `the body sent to ${service}${path} is not the expected one`, expected: body, actual: hit.body, differences: d, operator: "called", stackStart: this.assertCalled }); }
    return hit;
  }
}

export const fakeUpstreams = (): FakeUpstreamClient => new FakeUpstreamClient();

// ------------------------------------------------------------------------------------------------ responses
export interface ResponseLike { status: number; headers: Headers | Record<string, string | string[] | undefined>; text?: () => Promise<string>; body?: unknown }
const header = (r: ResponseLike, name: string): string | undefined => {
  if (typeof (r.headers as Headers).get === "function") return (r.headers as Headers).get(name) ?? undefined;
  const v = (r.headers as Record<string, string | string[] | undefined>)[name.toLowerCase()];
  return Array.isArray(v) ? v.join(", ") : v;
};
async function bodyJson(r: ResponseLike): Promise<unknown> {
  if (r.body !== undefined && typeof r.text !== "function") return typeof r.body === "string" ? JSON.parse(r.body) : r.body;
  const text = await r.text!();
  try { return JSON.parse(text); } catch { throw new PsoAssertionError({ message: "the response body is not JSON", expected: "a JSON body", actual: text.slice(0, 500), operator: "json" }); }
}

/** Status, headers and JSON body of an HTTP response (fetch Response or a {status, headers, body} object). Returns the parsed body. */
export async function assertResponse(r: ResponseLike, e: { status?: number; contentType?: string | RegExp; headers?: Record<string, string | RegExp>; json?: unknown; matches?: Record<string, unknown> }): Promise<unknown> {
  if (e.status !== undefined && r.status !== e.status) {
    let body: unknown; try { body = await bodyJson(r); } catch { body = undefined; }
    throw new PsoAssertionError({ message: `HTTP status ${r.status}, expected ${e.status}`, expected: e.status, actual: r.status, operator: "status", differences: [{ path: "status", kind: "changed", expected: String(e.status), actual: String(r.status) }, ...(body && typeof body === "object" && "code" in (body as object) ? [{ path: "$.code", kind: "changed" as const, actual: JSON.stringify((body as { code: unknown }).code) }] : [])], stackStart: assertResponse });
  }
  const want = { ...(e.headers ?? {}), ...(e.contentType ? { "content-type": e.contentType } : {}) };
  for (const [k, v] of Object.entries(want)) {
    const got = header(r, k);
    if (got === undefined || (v instanceof RegExp ? !v.test(got) : !got.toLowerCase().startsWith(v.toLowerCase()))) throw new PsoAssertionError({ message: `header ${k} is ${got === undefined ? "missing" : JSON.stringify(got)}`, expected: String(v), actual: got ?? "(missing)", operator: "header", stackStart: assertResponse });
  }
  if (e.json === undefined && e.matches === undefined) return undefined;
  const body = await bodyJson(r);
  if (e.json !== undefined) { const d = diffValues(e.json, body); if (d.length) throw new PsoAssertionError({ message: "the response body is not the expected one", expected: e.json, actual: body, differences: d, operator: "json", stackStart: assertResponse }); }
  if (e.matches) assertMatches(body, e.matches, "the response body does not match");
  return body;
}

/**
 * An RFC 9457 Problem Details response as every PSO runtime writes it: the status, `application/problem+json`, `type`, `title` and a
 * `status` member equal to the HTTP status, plus the PSO `code` when given. Returns the problem document.
 */
export async function assertProblem(r: ResponseLike, e: { status: number; code?: string; title?: string | RegExp; type?: string }): Promise<Record<string, unknown>> {
  await assertResponse(r, { status: e.status, contentType: "application/problem+json" });
  const p = (await bodyJson(r)) as Record<string, unknown>;
  const problems: Array<{ path: string; kind: "changed" | "missing"; expected: string; actual?: string }> = [];
  if (typeof p["type"] !== "string") problems.push({ path: "$.type", kind: "missing", expected: "a type URI" });
  if (typeof p["title"] !== "string") problems.push({ path: "$.title", kind: "missing", expected: "a title" });
  if (p["status"] !== e.status) problems.push({ path: "$.status", kind: "changed", expected: String(e.status), actual: JSON.stringify(p["status"]) });
  if (e.code !== undefined && p["code"] !== e.code) problems.push({ path: "$.code", kind: "changed", expected: JSON.stringify(e.code), actual: JSON.stringify(p["code"]) });
  if (e.type !== undefined && p["type"] !== e.type) problems.push({ path: "$.type", kind: "changed", expected: JSON.stringify(e.type), actual: JSON.stringify(p["type"]) });
  if (e.title !== undefined && !(e.title instanceof RegExp ? e.title.test(String(p["title"])) : p["title"] === e.title)) problems.push({ path: "$.title", kind: "changed", expected: String(e.title), actual: JSON.stringify(p["title"]) });
  if (problems.length) throw new PsoAssertionError({ message: "the response is not the expected RFC 9457 problem", expected: e, actual: p, differences: problems, operator: "problem", stackStart: assertProblem });
  return p;
}

/** The error is an UpstreamCallError of `service` (with the status / kind given). Returns it. */
export function assertUpstreamError(e: unknown, o: { service?: string; status?: number; kind?: string }): UpstreamCallError {
  if (!(e instanceof UpstreamCallError)) throw new PsoAssertionError({ message: "expected an UpstreamCallError", expected: "UpstreamCallError", actual: e instanceof Error ? `${e.name}: ${e.message}` : String(e), operator: "upstream" });
  const d = diffValues({ ...(o.service ? { service: o.service } : {}), ...(o.status !== undefined ? { status: o.status } : {}), ...(o.kind ? { kind: o.kind } : {}) }, { ...(o.service ? { service: e.service } : {}), ...(o.status !== undefined ? { status: e.status } : {}), ...(o.kind ? { kind: e.kind } : {}) });
  if (d.length) throw new PsoAssertionError({ message: "the upstream error is not the expected one", expected: o, actual: { service: e.service, status: e.status, kind: e.kind }, differences: d, operator: "upstream" });
  return e;
}

/**
 * The project's REAL security runtime (its configuration layers, the algorithm allow-list, required claims, the JWKS key provider) trusting
 * only a test issuer served on 127.0.0.1. `authenticate()` answers exactly what the orchestrator answers for an Authorization header.
 */
export async function createTestSecurity(o: { projectDir?: string; issuer?: TestIssuer } = {}): Promise<{ issuer: TestIssuer; authenticate(authorization?: string): Promise<AuthResult>; close(): Promise<void> }> {
  assertTestEnvironment("createTestSecurity");
  const issuer = o.issuer ?? new TestIssuer();
  await issuer.serve();
  const runtime = await SecurityRuntime.initialize({ projectDir: o.projectDir ?? process.cwd(), environment: "test", env: { ...process.env, ...issuer.env() }, register: false, sink: () => undefined });
  return {
    issuer,
    authenticate: (authorization) => runtime.authenticate({ headers: authorization === undefined ? {} : { authorization } } as never),
    close: () => issuer.close(),
  };
}
