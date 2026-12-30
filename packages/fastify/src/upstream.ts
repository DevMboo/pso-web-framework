import { randomBytes, randomUUID } from "node:crypto";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { currentPrincipal, describeOAuthClient, loadOAuthClientConfig, ServiceTokens } from "@pso/security";
import {
  backoffDelay, buildServicePath, checkProductionTransport, checkServiceCredentialTransport, CircuitBreaker, loadUpstreamPolicy, loadUpstreamResilience, loadUpstreams, log,
  isLoopbackHost, mayForwardBearer, parseRetryAfter, retryEligible, serviceAuthorization, TlsMaterial, traceContextFrom, traceparentOf, UpstreamCallError, UpstreamClient, UpstreamCredentials,
  type HttpLimits, type ResilienceSettings, type Telemetry, type UpstreamCallKind, type UpstreamCallOptions, type UpstreamPolicy, type UpstreamProblem, type UpstreamResponse,
} from "@pso/http";
import { currentOrchestratorRequest } from "./context.ts";
import { refuse } from "./start-error.ts";

export interface UpstreamService { host: string; port: number; prefix: string; policy: UpstreamPolicy; material?: TlsMaterial; resilience: ResilienceSettings; breaker?: CircuitBreaker }

/** The services of the workspace (pso.workspace.json, PSO_UPSTREAM_<NAME>*), with the transport and credential rules of @pso/http. */
export function loadUpstreamServices(env: NodeJS.ProcessEnv, projectDir: string, workspaceFile: string | undefined): Map<string, UpstreamService> {
  const problems: string[] = [];
  const out = new Map<string, UpstreamService>();
  let declared: ReturnType<typeof loadUpstreams> = new Map();
  try { declared = loadUpstreams(workspaceFile, env); } catch (e) { problems.push((e as Error).message); }
  for (const [name, t] of declared) {
    const policy = loadUpstreamPolicy(name, env, projectDir, problems);
    checkProductionTransport(name, t.host, policy, env, problems);
    checkServiceCredentialTransport(name, t.host, policy, problems);
    const resilience = loadUpstreamResilience(name, env, projectDir, problems);
    let material: TlsMaterial | undefined;
    if (policy.tls) try {
      material = new TlsMaterial(policy.tls, t.host); material.init();
      if (material.daysLeft !== undefined && material.daysLeft < 30) log("warn", "a TLS certificate configured for this upstream expires soon", { component: "security", service: name, daysLeft: material.daysLeft });
    } catch (e) { problems.push(`${name}: ${(e as Error).message}`); }
    out.set(name, { ...t, policy, resilience, ...(material ? { material } : {}), ...(resilience.breaker.enabled ? { breaker: new CircuitBreaker(name, resilience.breaker) } : {}) });
    log("info", "upstream configured", { component: "upstream", service: name, tls: !!policy.tls, mutualTls: !!policy.tls?.certFile, forward: policy.forward, ...(!policy.tls && !isLoopbackHost(t.host) ? { plaintext: true } : {}) });
    if (!policy.tls && !isLoopbackHost(t.host) && policy.allowPlaintext && (env["PSO_ENV"] ?? env["NODE_ENV"]) === "production") log("warn", "upstream is reached over plain HTTP because allowPlaintext is set for it: the connection is not encrypted and the caller's token is not sent", { component: "security", service: name });
  }
  UpstreamCredentials.tokens = undefined;
  const withAuth = [...out].filter(([, t]) => t.policy.auth).map(([n]) => n);
  if (withAuth.length) {
    try {
      const oauth = loadOAuthClientConfig({ projectDir, env });
      if (oauth) { UpstreamCredentials.tokens = new ServiceTokens(oauth); log("info", "service credentials configured", { component: "security", ...describeOAuthClient(oauth), upstreams: withAuth }); }
      else problems.push(`${withAuth.join(", ")}: uses service credentials but PSO_OAUTH_TOKEN_URI is not configured`);
    } catch (e) { problems.push(`oauth client: ${(e as Error).message}`); }
  }
  if (problems.length) refuse("invalid upstream configuration", problems.map((message) => ({ code: "PSO_CONFIG_INVALID_VALUE", message })));
  return out;
}

const REFUSED_HEADER = /^(connection|keep-alive|proxy-.*|te|trailer|transfer-encoding|upgrade|host|content-length|content-type|authorization|cookie|x-pso-.*|x-forwarded-.*|forwarded|x-correlation-id|traceparent|tracestate)$/i;
const TLS_FAILURE = /CERT|SELF_SIGNED|UNABLE_TO_(VERIFY|GET)|ERR_TLS|HOSTNAME_MISMATCH|DEPTH_ZERO|ERR_SSL|ALERT/;
const UNREACHABLE = new Set(["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN"]);
const RESET = new Set(["ECONNRESET", "EPIPE"]);

const OUTCOME: Partial<Record<UpstreamCallKind, Parameters<Telemetry["upstreamCall"]>[1]>> = { timeout: "timeout", unavailable: "unavailable", tls: "tls", response_too_large: "response_too_large", cancelled: "aborted" };

/** One attempt: the answer, or why there is none. `transient`: sending it again may work. */
type Attempt = { answer: { status: number; headers: Record<string, string>; body: Buffer } } | { error: UpstreamCallError; transient: boolean };

/**
 * The `UpstreamClient` of a Fastify orchestrator: the class, the options and the errors of @pso/http. It finds the current request in
 * the pipeline, and a route reaches only the services it declares (`metadata.services` in ROUTES.pso.ts). Which service may receive the caller's token, over which connection, how often a call
 * is repeated and when a circuit opens are the decisions of @pso/http; this class only carries them out.
 */
export class FastifyUpstreamClient extends UpstreamClient {
  private readonly services: ReadonlyMap<string, UpstreamService>;
  private readonly limits: HttpLimits;
  private readonly telemetry: Telemetry;
  private readonly forward: "bearer" | "none";
  constructor(services: ReadonlyMap<string, UpstreamService>, limits: HttpLimits, telemetry: Telemetry, forward: "bearer" | "none") { super(); this.services = services; this.limits = limits; this.telemetry = telemetry; this.forward = forward; }

  override async call<T = unknown>(service: string, path: string, opts: UpstreamCallOptions = {}): Promise<UpstreamResponse<T>> {
    const ctx = currentOrchestratorRequest(), correlationId = ctx?.correlationId ?? randomUUID();
    const refuse = (kind: UpstreamCallKind, message: string): never => {
      log("warn", "upstream call refused", { component: "upstream-client", service, reason: kind, detail: message, correlationId });
      throw new UpstreamCallError(service, kind, message);
    };
    const target = this.services.get(service);
    if (!target) return refuse("unknown_service", `"${service}" is not a service of this workspace`);
    const route = ctx?.route;
    if (route) {
      const declared = [...(route.service ? [route.service] : []), ...(route.services ?? [])];
      if (!declared.includes(service)) return refuse("policy", `route ${route.method} ${route.path} calls "${service}" but declares ${declared.length ? declared.map((d) => `"${d}"`).join(", ") : "no service"}: add it to metadata.services in ROUTES.pso.ts`);
    }
    const method = opts.method ?? "GET", L = this.limits;
    if (opts.body !== undefined && (method === "GET" || method === "DELETE")) return refuse("policy", `${method} calls do not take a body`);
    const timeoutMs = opts.timeoutMs ?? L.upstreamResponseTimeoutMs, maxResponse = opts.maxResponseBytes ?? L.maxUpstreamResponseBytes;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > L.upstreamResponseTimeoutMs) return refuse("policy", `timeoutMs must be a whole number between 1 and ${L.upstreamResponseTimeoutMs}`);
    const query = new URLSearchParams(Object.entries(opts.query ?? {}).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])).toString();
    const fullPath = `${target.prefix}${buildServicePath(service, path, opts.params)}${query ? `?${query}` : ""}`;

    const headers: Record<string, string> = { accept: opts.responseType === "text" ? "text/plain, */*;q=0.1" : "application/json" };
    for (const [k, v] of Object.entries(opts.headers ?? {})) {
      // eslint-disable-next-line no-control-regex
      if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(k) || REFUSED_HEADER.test(k) || typeof v !== "string" || /[\u0000-\u001f\u007f]/.test(v)) return refuse("policy", `the header "${k.slice(0, 40)}" cannot be set on an upstream call`);
      headers[k.toLowerCase()] = v;
    }
    const bearer = ctx?.req.headers.authorization, auth = target.policy.auth;
    if (auth && opts.credentials !== "none") {
      if (opts.credentials === "caller" && auth.mode === "client-credentials") return refuse("policy", `"${service}" receives this service's own token, never the caller's: leave credentials unset`);
      const a = await serviceAuthorization(auth, { routePublic: route?.public ?? false, callerAuthorization: bearer });
      if (a.kind === "refused") return refuse("policy", `the call to "${service}" cannot carry its service credentials: ${a.reason}`);
      if (a.kind === "failed") return refuse("credentials", `no token could be obtained for "${service}" from the identity provider (${a.code})`);
      if (a.kind === "token") headers["authorization"] = a.authorization;
    } else if (opts.credentials === "caller") {
      if (!ctx || !bearer) return refuse("policy", `credentials: "caller" was requested for "${service}" but the current request carries no bearer token`);
      const fwd = mayForwardBearer({ routePublic: route?.public === true, global: this.forward, policy: target.policy, tls: !!target.material, host: target.host, principalAudiences: currentPrincipal()?.audiences });
      if (!fwd.forward) return refuse("policy", `the caller's token may not be sent to "${service}": ${fwd.reason ?? "policy"}`);
      headers["authorization"] = bearer;
    }
    const payload = opts.body === undefined ? undefined : Buffer.from(JSON.stringify(opts.body), "utf8");
    if (payload) { headers["content-type"] = "application/json"; headers["content-length"] = String(payload.length); }
    headers["x-correlation-id"] = correlationId;
    const trace = ctx?.trace ?? traceContextFrom(undefined), spanId = randomBytes(8).toString("hex"), startedAtMs = Date.now();
    headers["traceparent"] = traceparentOf(trace, spanId);
    let outcome: Parameters<Telemetry["upstreamCall"]>[1] = "bad_gateway";

    const deadlineAt = Date.now() + timeoutMs, retry = target.resilience.retry;
    const attempts = retryEligible(method, headers, retry) ? retry.maxAttempts : 1;
    const gone = new AbortController();
    const onClose = (): void => { if (ctx && !ctx.res.writableFinished) gone.abort(); }; // the caller went away: the work done for it stops
    ctx?.res.once("close", onClose);
    const signal = opts.signal ? AbortSignal.any([gone.signal, opts.signal]) : gone.signal;
    try {
      let last: UpstreamCallError | undefined;
      for (let n = 1; ; n++) {
        const permit = target.breaker?.acquire();
        if (permit && !("epoch" in permit)) { outcome = "circuit_open"; throw last ?? new UpstreamCallError(service, "unavailable", `the circuit of "${service}" is open: the call was not sent`, { circuitOpen: true, retryAfterSeconds: Math.max(1, Math.ceil(permit.refusedForMs / 1000)) }); }
        const r = await this.attempt(service, target, { method, path: fullPath, headers }, payload, { deadlineAt, maxResponse, signal });
        if (permit) { if ("error" in r && r.error.kind === "cancelled") target.breaker?.release(permit); else target.breaker?.record(permit, "error" in r || r.answer.status >= 500); }
        let transient: boolean, hint: number | undefined;
        if ("error" in r) { last = r.error; transient = r.transient; outcome = OUTCOME[r.error.kind] ?? "bad_gateway"; }
        else {
          const { status } = r.answer;
          if (status < 500) outcome = "ok";
          if (status >= 200 && status <= 299) return { status, headers: r.answer.headers, data: this.read<T>(service, r.answer, opts.responseType) };
          const problem = problemOf(r.answer.headers["content-type"] ?? "", r.answer.body);
          last = new UpstreamCallError(service, "status", `"${service}" answered ${status}`, { status, ...(problem ? { problem } : {}) });
          transient = status === 502 || status === 503 || status === 504;
          hint = parseRetryAfter(r.answer.headers["retry-after"]);
        }
        const waitMs = hint ?? backoffDelay(n, retry);
        if (!transient || n >= attempts || Date.now() + waitMs >= deadlineAt) {
          if (last.kind !== "status" && last.kind !== "cancelled") log("warn", "upstream call failed", { component: "upstream-client", service, reason: last.kind, correlationId });
          throw last;
        }
        this.telemetry.upstreamRetry(service);
        await new Promise((ok) => setTimeout(ok, waitMs));
        if (signal.aborted) throw new UpstreamCallError(service, "cancelled", `the call to "${service}" was cancelled`);
      }
    } finally {
      ctx?.res.off("close", onClose);
      this.telemetry.upstreamCall(service, outcome, (Date.now() - startedAtMs) / 1000, { traceId: trace.traceId, spanId, parentSpanId: trace.spanId, startedAtMs });
    }
  }

  private read<T>(service: string, answer: { status: number; headers: Record<string, string>; body: Buffer }, type: "json" | "text" | undefined): T {
    if (type === "text") return answer.body.toString("utf8") as T;
    if (answer.body.length === 0) return undefined as T;
    if (!/^application\/([a-z0-9.-]+\+)?json\b/i.test(answer.headers["content-type"] ?? "")) throw new UpstreamCallError(service, "invalid_response", `"${service}" answered ${answer.status} with a body that is not JSON`);
    try { return JSON.parse(answer.body.toString("utf8")) as T; } catch { throw new UpstreamCallError(service, "invalid_response", `"${service}" answered ${answer.status} with invalid JSON`); }
  }

  private attempt(service: string, t: UpstreamService, r: { method: string; path: string; headers: Record<string, string> }, payload: Buffer | undefined, o: { deadlineAt: number; maxResponse: number; signal: AbortSignal }): Promise<Attempt> {
    return new Promise<Attempt>((done) => {
      const fail = (kind: UpstreamCallKind, message: string, transient = false): void => finish({ error: new UpstreamCallError(service, kind, message), transient });
      const cancelled = (): void => fail("cancelled", `the call to "${service}" was cancelled`);
      let settled = false;
      let request: ClientRequest | undefined;
      const finish = (a: Attempt): void => {
        if (settled) return;
        settled = true; clearTimeout(timer); o.signal.removeEventListener("abort", cancelled);
        if ("error" in a) request?.destroy();
        done(a);
      };
      const timer = setTimeout(() => fail("timeout", `"${service}" did not answer in time`), Math.max(1, o.deadlineAt - Date.now()));
      if (o.signal.aborted) return cancelled();
      o.signal.addEventListener("abort", cancelled, { once: true });
      const options = { host: t.host, port: t.port, ...r, timeout: this.limits.upstreamTimeoutMs };
      const onResponse = (res: IncomingMessage): void => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > o.maxResponse) fail("response_too_large", `the response of "${service}" is larger than the limit (${o.maxResponse} bytes)`); else chunks.push(c);
        });
        res.on("error", () => fail("invalid_response", `the response of "${service}" was interrupted`));
        res.on("end", () => finish({ answer: { status: res.statusCode ?? 0, headers: Object.fromEntries(Object.entries(res.headers).filter(([k, v]) => k !== "set-cookie" && v !== undefined).map(([k, v]) => [k, String(v)])), body: Buffer.concat(chunks) } }));
      };
      // a redirect is an answer like any other: it is never followed, so a service cannot steer a call to another host
      request = t.material ? httpsRequest({ ...options, agent: t.material.current(), ...(t.material.serverName ? { servername: t.material.serverName } : {}) }, onResponse) : httpRequest(options, onResponse);
      request.on("timeout", () => fail("timeout", `"${service}" did not answer in time`, true));
      request.on("error", (e: NodeJS.ErrnoException) => {
        const code = e.code ?? "";
        if (TLS_FAILURE.test(code)) fail("tls", `the TLS connection to "${service}" could not be established or verified`);
        else if (UNREACHABLE.has(code)) fail("unavailable", `"${service}" could not be reached`, true);
        else if (code === "ETIMEDOUT") fail("timeout", `"${service}" did not answer in time`, true);
        else fail("invalid_response", `the exchange with "${service}" was interrupted`, RESET.has(code));
      });
      request.end(payload);
    });
  }
}

function problemOf(contentType: string, body: Buffer): UpstreamProblem | undefined {
  if (!/^application\/(problem\+)?json\b/i.test(contentType)) return undefined;
  try {
    const o = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
    const p: UpstreamProblem = {};
    for (const k of ["type", "title", "code", "detail"] as const) if (typeof o[k] === "string") p[k] = o[k].slice(0, 500);
    if (typeof o["status"] === "number") p.status = o["status"];
    return Object.keys(p).length ? p : undefined;
  } catch { return undefined; }
}
