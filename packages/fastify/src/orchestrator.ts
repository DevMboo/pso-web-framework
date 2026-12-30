import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { BlockList, isIP, type AddressInfo } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest, type HTTPMethods } from "fastify";
import { detectNodeStructure, findWorkspaceRoot, nodeLayout, WORKSPACE_FILE, type ActiveRoute } from "@pso/core";
import { runInSecurityContext, SecurityConfigError, SecurityInitError, SecurityRuntime, type JwksDeps } from "@pso/security";
import {
  buildProblem, checkDeclaration, checkProjectConfig, clientAddress, configureLogging, describeError, effectiveEnv, fileFieldsOf, isActionResult, isDto, loadDiagnostics, loadHttpLimits, loadOtlp,
  loadRateLimitConfig, loadSecretFiles, LocalRateLimiter, log, OwnedResources, PROBLEM_CONTENT_TYPE, Readiness, RedisRateLimiter, shutdownOnSignals, StartupError, startOtel, Telemetry, tokenMatches, traceContextFrom,
  traceparentOf, UpstreamClient, validatorsOf, type FieldValidator, type HttpLimits, type OnReady, type OnShutdown,
} from "@pso/http";
import { installJwtGuard, loadComponents } from "./components.ts";
import { currentOrchestratorRequest, runWithRequest, type OrchestratorRequest } from "./context.ts";
import { container, controllerOf, loadModel, modulesRootOf, parametersOf, routeMatcher, type Ctor } from "./model.ts";
import { answerError, applyPolicy, argumentsOf, rateHeaders, rateRefusal, Refused, sendProblem, type RateLimiting } from "./pipeline.ts";
import { refuse } from "./start-error.ts";
import { loadUpstreamServices, FastifyUpstreamClient } from "./upstream.ts";

export interface OrchestratorOptions {
  /** the COMPILED application (dist): it holds modules/ and .app/ */
  appDir: string;
  /** the project directory, where pso.config.json is (default: the parent of appDir) */
  projectDir?: string;
  /** pso.workspace.json: the services this orchestrator may call (default: PSO_WORKSPACE, else the workspace the project is in) */
  workspaceFile?: string;
  /** the port when PORT is not set (default 3000) */
  port?: number;
  host?: string;
  /** the configuration (default: process.env) */
  env?: NodeJS.ProcessEnv;
  /**
   * registers Fastify plugins and hooks (compression, metrics...) before the routes. It cannot open a door: a request that no ROUTES.pso.ts
   * declares is a 404 before Fastify sees it, whatever a plugin registers
   */
  configure?: (app: FastifyInstance) => void | Promise<void>;
  /** test hook: what replaces a provider, by its class (see @pso/fastify/testing) */
  replace?: ReadonlyArray<readonly [Ctor | string, unknown]>;
  /** test hook: dependencies of the key provider (resolver, clock) */
  securityDeps?: JwksDeps;
}

export interface PsoFastifyOrchestrator {
  readonly app: FastifyInstance;
  /** the routes of ROUTES.pso.ts that passed validation: the only ones that exist */
  readonly routes: readonly ActiveRoute[];
  /** Starts to accept requests; returns the address, such as http://127.0.0.1:3000 */
  listen(): Promise<string>;
  /** Stops accepting, lets the running requests finish, then releases everything. Idempotent. */
  close(): Promise<void>;
  readonly shutdown: { graceMs: number; cleanupMs: number; deadlineMs: number };
}

type Listener = (req: IncomingMessage, res: ServerResponse) => void;
type Tls = { cert: Buffer; key: Buffer; ca?: Buffer; requestCert?: boolean; rejectUnauthorized?: boolean };

const json = (res: ServerResponse, status: number, value: unknown): void => {
  const data = JSON.stringify(value);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(data) });
  res.end(data);
};
/** What an action returned, sent through Fastify, so the hooks of its plugins see it. */
function answer(reply: FastifyReply, value: unknown, successful: number): FastifyReply {
  if (reply.sent || reply.raw.headersSent) return reply; // the action answered itself, with @Res()
  const explicit = isActionResult(value), status = explicit ? value.status : successful, body = explicit ? value.body : value;
  if (explicit) for (const [k, v] of Object.entries(value.headers)) reply.header(k, v);
  reply.code(status);
  if (status === 204 || status === 304) return reply.send();
  return reply.type("application/json; charset=utf-8").send(JSON.stringify(body === undefined ? null : body));
}
/** The security runtime logs JSON lines; they go through the same logger as everything else. */
function securityLine(line: string): void {
  try { const { ts: _ts, level, msg, ...rest } = JSON.parse(line) as Record<string, unknown>; log(String(level ?? "info"), String(msg ?? ""), rest); } catch { log("info", line.slice(0, 500), { component: "security" }); }
}

function inboundTls(env: NodeJS.ProcessEnv): Tls | undefined {
  const at = (n: string): string | undefined => env[n]?.trim() || undefined;
  const cert = at("PSO_HTTP_TLS_CERT_FILE"), key = at("PSO_HTTP_TLS_KEY_FILE"), ca = at("PSO_HTTP_TLS_CLIENT_CA_FILE");
  if (!cert && !key && !ca) return undefined;
  if (!cert || !key) return refuse("invalid inbound TLS configuration", [{ code: "PSO_HTTP_TLS_CONFIG", message: "PSO_HTTP_TLS_CERT_FILE and PSO_HTTP_TLS_KEY_FILE must be set together" }]);
  const read = (name: string, file: string): Buffer => { try { return readFileSync(file); } catch (e) { return refuse("invalid inbound TLS configuration", [{ code: "PSO_HTTP_TLS_CONFIG", message: `${name} (${file}) cannot be read: ${(e as NodeJS.ErrnoException).code ?? "error"}` }]); } };
  return { cert: read("PSO_HTTP_TLS_CERT_FILE", cert), key: read("PSO_HTTP_TLS_KEY_FILE", key), ...(ca ? { ca: read("PSO_HTTP_TLS_CLIENT_CA_FILE", ca), requestCert: true, rejectUnauthorized: true } : {}) };
}

const workspaceOf = (projectDir: string): string | undefined => { const root = findWorkspaceRoot(projectDir); return root ? join(root, WORKSPACE_FILE) : undefined; };
function nameOf(projectDir: string, env: NodeJS.ProcessEnv): string {
  let declared: unknown;
  try { declared = (JSON.parse(readFileSync(join(projectDir, "package.json"), "utf8")) as { name?: unknown }).name; } catch { /* no package.json */ }
  const raw = env["PSO_SERVICE"] ?? (typeof declared === "string" && declared ? declared.replace(/^@[^/]+\//, "") : basename(projectDir));
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "orchestrator";
}

/** What this orchestrator does not have is refused at start-up, never ignored. */
function refuseUnsupported(appDir: string, projectDir: string, env: NodeJS.ProcessEnv, modules: ReturnType<typeof loadModel>["modules"]): void {
  const issues: Array<{ code: string; message: string }> = [];
  const add = (message: string): void => { issues.push({ code: "PSO_FASTIFY_UNSUPPORTED", message: `${message} is not available in the Fastify orchestrator; an orchestrator created with --runtime pso has it` }); };
  let configured = false;
  try { configured = (JSON.parse(readFileSync(join(projectDir, "pso.config.json"), "utf8")) as { dispatch?: { enabled?: unknown } }).dispatch?.enabled === true; } catch { /* no configuration file */ }
  if (existsSync(join(appDir, "dispatch")) || env["PSO_DISPATCH_ENABLED"] === "true" || configured) add("PSO Dispatch");
  for (const m of modules) {
    if (m.def?.channels?.length) add(`PSO Channels (module "${m.model.dir}")`);
    for (const c of (m.def?.controllers ?? []) as Ctor[]) for (const a of Object.getOwnPropertyNames(c.prototype)) for (const p of parametersOf(c, a)) if (p.kind === "body" && isDto(p.dto) && fileFieldsOf(p.dto as Ctor).size) add(`a file upload (${c.name}.${a})`);
  }
  if (issues.length) refuse("this application uses a feature this orchestrator does not have", issues);
}

/** Parameters are checked before the first request. A body that is not a DTO would reach the services unchecked; a DTO rule that cannot run would only fail with the first request. */
function checkBodies(modules: ReturnType<typeof loadModel>["modules"], routes: readonly ActiveRoute[]): void {
  const issues: Array<{ code: string; message: string }> = [];
  for (const r of routes) {
    const def = modules.find((m) => m.model.dir === r.module)?.def, c = controllerOf(modules, r), at = `${r.controller}.${r.action}`;
    for (const p of parametersOf(c, r.action).filter((x) => x.kind === "body")) {
      if (!isDto(p.dto)) issues.push({ code: "PSO_DTO_REQUIRED", message: `${at} has a @Body() without a DTO: name a class with @Dto(), as in @Body(CreateOrderDto), so unknown members are refused` });
      else {
        for (const d of checkDeclaration(p.dto as Ctor)) issues.push({ code: "PSO_DTO_INVALID", message: `${at}: ${d}` });
        for (const v of validatorsOf(p.dto as Ctor)) if (!(def?.providers ?? []).includes(v)) issues.push({ code: "PSO_DTO_VALIDATOR_UNREGISTERED", message: `${at}: validator ${v.name} must be listed in the providers of module "${r.module}"` });
      }
    }
  }
  if (issues.length) refuse("invalid action parameters", issues);
}

function whole(env: NodeJS.ProcessEnv, name: string, def: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return def;
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) refuse("invalid configuration", [{ code: "PSO_CONFIG_INVALID_VALUE", message: `${name} must be a whole number between ${min} and ${max}` }]);
  return Number(raw);
}

async function rateLimiting(env: NodeJS.ProcessEnv, projectDir: string, owned: OwnedResources): Promise<RateLimiting> {
  try {
    const config = loadRateLimitConfig(env, projectDir);
    let limiter: RateLimiting["limiter"];
    if (config.enabled || config.routes.size > 0) {
      if (config.provider === "redis") { const r = new RedisRateLimiter(config.redisUrl!, config.prefix, config.onFailure); await r.init(); limiter = r; } else limiter = new LocalRateLimiter(config.maxKeys);
      const l = limiter;
      owned.add("rate-limit", () => l.close());
    }
    let trusted: BlockList | undefined;
    for (const e of config.trustedProxies) {
      const [addr = "", bits] = e.split("/"), family = isIP(addr) === 6 ? "ipv6" as const : "ipv4" as const;
      trusted ??= new BlockList();
      if (bits === undefined) trusted.addAddress(addr, family); else trusted.addSubnet(addr, Number(bits), family);
    }
    return { config, limiter, trusted };
  } catch (e) { return refuse("rate limiting could not start", [{ code: "PSO_RATE_LIMIT_CONFIG", message: (e as Error).message.split("\nnothing was started")[0]! }]); }
}

const RELEASE_ORDER = ["hooks", "probes", "rate-limit", "fastify", "security", "otel", "http"];
const HEADERS = { "x-content-type-options": "nosniff", "cache-control": "no-store", "content-security-policy": "default-src 'none'; frame-ancestors 'none'" } as const;
const pathOf = (req: IncomingMessage): string => (req.url ?? "/").split("?")[0]!;

/**
 * Builds the orchestrator: configuration, services, MODULE.pso.ts and ROUTES.pso.ts, security, Fastify. Anything wrong is a StartupError:
 * what was acquired is released, no route is active and nothing listens.
 */
export async function createOrchestrator(o: OrchestratorOptions): Promise<PsoFastifyOrchestrator> {
  const owned = new OwnedResources();
  try { return await build(o, owned); }
  catch (e) { await owned.releaseAll(); throw e; }
}

async function build(o: OrchestratorOptions, owned: OwnedResources): Promise<PsoFastifyOrchestrator> {
  const env = o.env ?? process.env, appDir = resolve(o.appDir), projectDir = o.projectDir ?? dirname(appDir);
  const environment = env["PSO_ENV"] ?? env["NODE_ENV"] ?? "development";
  let eff: NodeJS.ProcessEnv, limits: HttpLimits;
  try {
    loadSecretFiles(env); // secrets mounted as files become variables first
    eff = effectiveEnv(env, projectDir); limits = loadHttpLimits(eff); configureLogging(eff);
    for (const w of checkProjectConfig(env, projectDir).warnings) log("warn", "unknown configuration key ignored", { component: "config", code: w.code, detail: w.message, source: w.file });
  } catch (e) { return refuse("invalid configuration", [{ code: "PSO_CONFIG_INVALID_VALUE", message: (e as Error).message }]); }
  const service = nameOf(projectDir, env), port = whole(env, "PORT", o.port ?? 3000, 0, 65_535), host = o.host ?? env["HOST"] ?? "127.0.0.1";
  log("info", "starting orchestrator", { component: "startup", service, environment, framework: "fastify", node: process.version });
  const shutdown = (() => { const graceMs = whole(eff, "PSO_SHUTDOWN_GRACE_MS", 5000, 0, 300_000), cleanupMs = whole(eff, "PSO_SHUTDOWN_CLEANUP_MS", 10_000, 1000, 120_000); return { graceMs, cleanupMs, deadlineMs: graceMs + cleanupMs + 1000 }; })();
  const tls = inboundTls(env);

  const telemetry = new Telemetry(service);
  const upstreams = loadUpstreamServices(env, projectDir, o.workspaceFile ?? env["PSO_WORKSPACE"] ?? workspaceOf(projectDir));
  telemetry.externals.upstreamCircuits = () => Object.fromEntries([...upstreams].flatMap(([n, t]) => (t.breaker ? [[n, t.breaker.snapshot()] as const] : [])));

  // ---- what exists: the declarations, checked by the validator of the PSO orchestrator ----
  const structure = detectNodeStructure(appDir), layout = nodeLayout("modular"), modulesRoot = modulesRootOf(appDir, layout.modulesDir);
  if (structure.problems.length || structure.structure !== "modular") refuse("the application structure is not valid", (structure.problems.length ? structure.problems : ["a Fastify orchestrator uses the modular structure (src/.app and src/modules)"]).map((message) => ({ code: "PSO_STRUCTURE_MIXED", message })));
  const components = loadComponents(appDir, modulesRoot, layout);
  const custom = installJwtGuard(components.guards, projectDir, env, environment);
  const model = loadModel(modulesRoot, layout.modulesDir, layout.routesFile, { guards: new Set(components.guards.keys()), middleware: new Set(components.middleware.keys()), filters: new Set(components.filters.keys()), interceptors: new Set(components.interceptors.keys()) });
  if (!model.ok) {
    for (const d of model.diagnostics) log("error", d.message.split("\n")[0]!, { code: d.code, file: d.file, detail: d.message });
    throw new StartupError(`route validation failed (${model.diagnostics.length} diagnostic(s)); no route was activated`, model.diagnostics);
  }
  const { modules, routes } = model;
  refuseUnsupported(appDir, projectDir, env, modules);
  checkBodies(modules, routes);
  const missing = new Map<string, string[]>();
  for (const r of routes) for (const name of [...(r.service ? [r.service] : []), ...(r.services ?? [])]) if (!upstreams.has(name)) missing.set(name, [...(missing.get(name) ?? []), `${r.method} ${r.path}`]);
  for (const [name, at] of missing) log("warn", "routes call a service that is not registered: they answer 502 until it is", { component: "upstream", service: name, routes: at });

  // ---- security: configuration and keys, before anything listens ----
  let security: SecurityRuntime | undefined;
  if (routes.some((r) => r.guards.includes("jwt"))) {
    try { security = await SecurityRuntime.initialize({ projectDir, env, sink: securityLine, ...(o.securityDeps ? { deps: o.securityDeps } : {}) }); }
    catch (e) {
      const issues = e instanceof SecurityConfigError ? e.issues : [{ code: e instanceof SecurityInitError ? "PSO_SEC_INIT" : "PSO_SEC_ERROR", message: (e as Error).message }];
      if (!custom || !issues.every((i) => i.code === "PSO_SEC_MISSING")) refuse("security initialization failed; no route is active", issues.map((i) => ({ code: i.code, message: i.message })));
    }
    if (security) { const s = security; owned.add("security", () => s.close()); }
  }
  const forward = security?.config.propagation.forward ?? (env["PSO_FORWARD_CREDENTIALS"] === "none" ? "none" : "bearer");
  const rate = await rateLimiting(eff, projectDir, owned);
  telemetry.externals.rateLimit = () => (rate.limiter ? { provider: rate.limiter.kind, ...rate.limiter.stats() } : undefined);
  let diagnostics: ReturnType<typeof loadDiagnostics>, otlp: ReturnType<typeof loadOtlp>;
  try { diagnostics = loadDiagnostics(eff); otlp = loadOtlp(env, service); } catch (e) { return refuse("invalid telemetry configuration", [{ code: "PSO_CONFIG_INVALID_VALUE", message: (e as Error).message }]); }

  // ---- the controllers and what they depend on ----
  const resolveClass = container([...(o.replace ?? []), [UpstreamClient as unknown as Ctor, new FastifyUpstreamClient(upstreams, limits, telemetry, forward)]]);
  for (const m of modules) for (const c of [...((m.def?.providers ?? []) as Ctor[]), ...((m.def?.controllers ?? []) as Ctor[])]) {
    try { resolveClass(c); } catch (e) { if (e instanceof StartupError) throw e; refuse("a provider or controller could not be created", [{ code: "PSO_FASTIFY_CREATE", message: `${c.name}: ${(e as Error).message.split("\n")[0]!}` }]); }
  }

  const checkMs = Math.max(100, Math.min(1000, Math.floor(limits.headersTimeoutMs / 2)));
  const serverOptions = { maxHeaderSize: limits.maxHeaderBytes, connectionsCheckingInterval: checkMs };
  const waiting = new Set<object>(); // accepted connections whose first request has not arrived yet: a drain gives them a moment
  let inFlight = 0, draining = false;
  let receive!: Listener;
  const listener: Listener = (req, res) => { waiting.delete(req.socket); runInSecurityContext(() => receive(req, res)); };
  const server = tls ? createHttpsServer({ ...serverOptions, minVersion: "TLSv1.2", ...tls }, listener) as unknown as Server : createServer(serverOptions, listener);
  let handle!: Listener;
  const app: FastifyInstance = fastify({
    serverFactory: (h) => { handle = h as Listener; return server; }, logger: false, exposeHeadRoutes: false, requestIdHeader: false, genReqId: () => currentOrchestratorRequest()?.correlationId ?? randomUUID(),
    return503OnClosing: false, routerOptions: { maxParamLength: limits.maxHeaderBytes },
  });
  owned.add("fastify", () => app.close());

  let readyState: "waiting" | "done" = "waiting";
  const readiness = new Readiness({
    intervalMs: whole(eff, "PSO_READINESS_INTERVAL_MS", 5000, 250, 300_000), timeoutMs: whole(eff, "PSO_READINESS_TIMEOUT_MS", 2000, 50, 60_000), state: () => telemetry.state,
    onChange: (name, r) => log(r.status === "UP" ? "info" : r.required ? "error" : "warn", r.status === "UP" ? "dependency available" : "dependency unavailable", { component: "readiness", dependency: name, required: r.required, ...(r.detail ? { detail: r.detail } : {}) }),
  });
  const optional = new Set((eff["PSO_READINESS_OPTIONAL"] ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  if (rate.limiter?.health) { const l = rate.limiter; readiness.add({ name: "rateLimit", required: rate.config.onFailure === "closed" && !optional.has("ratelimit"), probe: () => l.health!() }); }
  telemetry.externals.readiness = () => ({ status: readiness.report().status });
  const match = routeMatcher(routes);

  // 1. the request itself: its identity, the headers of every answer, the access log, the load the process accepts
  const identify = (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
    const incoming = req.headers["x-correlation-id"], startedAtMs = Date.now(), started = performance.now(), method = req.method ?? "GET", path = pathOf(req);
    const current: OrchestratorRequest = { correlationId: typeof incoming === "string" && /^[A-Za-z0-9._-]{8,64}$/.test(incoming) ? incoming : randomUUID(), trace: traceContextFrom(req.headers["traceparent"]), req, res };
    const { correlationId, trace } = current;
    for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
    res.setHeader("x-correlation-id", correlationId);
    if (draining) res.setHeader("connection", "close");
    runWithRequest(current, () => {
      if (limits.maxConcurrentRequests > 0 && inFlight >= limits.maxConcurrentRequests) return sendProblem(req, res, 503, "server_busy", { headers: { "retry-after": "1" } });
      inFlight++;
      if (path === "/_pso/telemetry" && method === "GET" && diagnostics.token) { // answers only a caller with the token, and does not count itself
        res.once("close", () => { inFlight--; });
        if (!tokenMatches(req.headers["authorization"], diagnostics.token)) return sendProblem(req, res, 401, "unauthorized");
        return json(res, 200, telemetry.snapshot());
      }
      res.setHeader("traceparent", traceparentOf(trace));
      telemetry.requestStarted();
      res.once("close", () => {
        inFlight--;
        const seconds = (performance.now() - started) / 1000, status = res.writableFinished ? res.statusCode : 499;
        const probe = path === "/health/live" || path === "/health/ready";
        telemetry.requestFinished({ method, route: current.route?.path ?? (probe ? path : "unmatched"), status, seconds, trace, startedAtMs, correlationId });
        log("info", "request", { correlationId, traceId: trace.traceId, spanId: trace.spanId, method, path, status, ms: Math.round(seconds * 1e6) / 1e3 });
      });
      next();
    });
  };
  // 2. the probes, never limited; then the rate limit of the address; then ROUTES.pso.ts: what it does not declare does not exist
  const admit = (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
    const path = pathOf(req), current = currentOrchestratorRequest()!;
    if (req.method === "GET" && path === "/health/live") return json(res, 200, { status: "UP" });
    if (req.method === "GET" && path === "/health/ready") {
      const r = readiness.report(), body = { status: r.status, upstreams: upstreams.size, ...(Object.keys(r.checks).length ? { checks: r.checks } : {}) };
      if (r.status !== "UP") res.setHeader("retry-after", "5");
      return json(res, r.status === "UP" ? 200 : 503, r.status === "UP" ? body : { ...body, state: r.state });
    }
    void (async () => {
      if (rate.limiter && rate.config.enabled) {
        const d = await rate.limiter.check(`ip:${clientAddress(req, rate.trusted)}`, rate.config.policy);
        if (!d.allowed) { const e = rateRefusal(d); return sendProblem(req, res, e.status, e.message, { headers: e.headers }); }
        if (d.remaining >= 0) for (const [k, v] of Object.entries(rateHeaders(d))) res.setHeader(k, v);
      }
      const route = match(req.method ?? "GET", path);
      if (!route) return sendProblem(req, res, 404, "not_found");
      current.route = route;
      next();
    })().catch((e: unknown) => { log("error", "unhandled error outside the request pipeline", { component: "http", correlationId: current.correlationId, ...describeError(e, false) }); sendProblem(req, res, 500, "internal_error"); });
  };
  receive = (req, res) => identify(req, res, () => admit(req, res, () => handle(req, res)));

  const wantsDetails = /^(true|1|yes)$/i.test((eff["PSO_LOG_ERROR_DETAILS"] ?? "").trim());
  if (wantsDetails && environment === "production") log("warn", "logging.errorDetails is ignored in production", { component: "config" });
  // 3. Fastify: its plugins, then the policy, the interceptors and the action of each declared route
  // an answer written straight to the response (a problem, a middleware or a filter) takes the reply out of Fastify's hands
  const direct = async (reply: FastifyReply, write: () => Promise<void>): Promise<void> => { reply.hijack(); await write(); if (!reply.raw.writableEnded && !reply.raw.headersSent) reply.raw.end(); };
  app.setErrorHandler((e: unknown, request: FastifyRequest, reply: FastifyReply) => direct(reply, () => answerError(e, request.raw, reply.raw, components, wantsDetails && environment !== "production")));
  app.setNotFoundHandler((request, reply) => direct(reply, async () => sendProblem(request.raw, reply.raw, 404, "not_found")));
  app.removeAllContentTypeParsers(); // the body is read after the policy accepted the caller, by the action that declares one
  app.addContentTypeParser("*", (_request, _payload, done) => { done(null, undefined); });
  try {
    await o.configure?.(app);
    for (const route of routes) {
      const cls = controllerOf(modules, route), controller = resolveClass<Record<string, (...a: unknown[]) => unknown>>(cls), params = parametersOf(cls, route.action), successful = route.method === "POST" ? 201 : 200;
      app.route({
        method: route.method as HTTPMethods, url: route.path,
        onRequest: async (request, reply) => {
          if (currentOrchestratorRequest()?.route !== route) throw new Refused(404, "not_found"); // the route Fastify chose must be the one ROUTES.pso.ts declares for this request
          if (await applyPolicy(route, request.raw, reply.raw, components, security, rate)) { reply.hijack(); return reply; }
          return undefined;
        },
        handler: async (request, reply) => {
          const action = async (): Promise<unknown> => controller[route.action]!(...await argumentsOf(params, request, reply, limits.maxBodyBytes, (v) => resolveClass<FieldValidator>(v as Ctor)));
          const run = route.interceptors.reduceRight<() => Promise<unknown>>((inner, name) => async () => components.interceptors.get(name)!({ req: request.raw, res: reply.raw, route }, inner), action);
          return answer(reply, await run(), successful);
        },
      });
    }
    await app.ready();
  } catch (e) { return refuse("the Fastify application could not be created", [{ code: "PSO_FASTIFY_CREATE", message: (e as Error).message.split("\n")[0]! }]); }

  server.maxConnections = limits.maxConnections; server.headersTimeout = limits.headersTimeoutMs; server.requestTimeout = limits.requestTimeoutMs; server.keepAliveTimeout = limits.keepAliveTimeoutMs;
  server.on("connection", (s) => { waiting.add(s); s.once("close", () => { waiting.delete(s); }); });
  server.removeAllListeners("clientError"); // Fastify's answer is not a problem
  server.on("clientError", (e: NodeJS.ErrnoException, socket) => { // malformed or oversized headers: an answer, not a silent drop
    if (!socket.writable) { socket.destroy(); return; }
    const big = e.code === "HPE_HEADER_OVERFLOW", body = JSON.stringify(buildProblem(big ? 431 : 400, big ? "header_fields_too_large" : "bad_request", { correlationId: randomUUID() }));
    socket.end(`HTTP/1.1 ${big ? "431 Request Header Fields Too Large" : "400 Bad Request"}\r\ncontent-type: ${PROBLEM_CONTENT_TYPE}\r\nconnection: close\r\ncache-control: no-store\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  });
  let stopped: Promise<void> | undefined;
  const stopListening = (): Promise<void> => (stopped ??= new Promise((ok) => { server.close(() => ok()); }));
  owned.add("http", async () => { const done = stopListening(); server.closeAllConnections(); await done; });

  // providers with onReady / onShutdown, in the order the modules declare them (the hooks of the PSO orchestrator)
  const hooks = modules.flatMap((m) => ((m.def?.providers ?? []) as Ctor[]).map((p) => ({ name: p.name, instance: resolveClass<Partial<OnReady & OnShutdown>>(p) }))).filter((h) => typeof h.instance?.onReady === "function" || typeof h.instance?.onShutdown === "function");
  const runHooks = async (): Promise<void> => {
    const ran: typeof hooks = [];
    owned.add("hooks", async () => { for (const h of ran.reverse()) try { await h.instance.onShutdown?.(); } catch (e) { log("warn", "a shutdown hook failed; continuing", { component: "lifecycle", hook: h.name, ...describeError(e, false) }); } });
    for (const h of hooks) {
      try { await h.instance.onReady?.(); }
      catch (e) { log("error", "a start-up hook failed", { component: "lifecycle", hook: h.name, ...describeError(e, wantsDetails) }); refuse("a start-up hook failed", [{ code: "PSO_HOOK_FAILED", message: `${h.name}.onReady failed` }]); }
      ran.push(h);
    }
  };

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => (closing ??= (async () => {
    telemetry.beginShutdown();
    log("info", "shutdown started", { component: "lifecycle", inFlight, ...shutdown });
    draining = true;
    if (server.listening) void stopListening();
    server.closeIdleConnections();
    const deadline = Date.now() + shutdown.graceMs, first = Date.now() + Math.min(shutdown.graceMs, 1000);
    while ((inFlight > 0 || (waiting.size > 0 && Date.now() < first)) && Date.now() < deadline) { await new Promise((r) => setTimeout(r, 15)); server.closeIdleConnections(); }
    if (inFlight > 0) log("warn", "the shutdown grace period ended with requests still running; their connections are closed now", { component: "http", interrupted: inFlight });
    for (const name of RELEASE_ORDER) await owned.release(name);
    await owned.releaseAll();
    telemetry.endShutdown();
  })());

  return {
    app, routes, shutdown, close,
    async listen() {
      if (readyState === "done") throw new Error("listen() was already called");
      readyState = "done";
      try {
        if (otlp) {
          const otel = await startOtel(otlp, telemetry, { currentTrace: () => { const t = currentOrchestratorRequest()?.trace; return t ? { traceId: t.traceId, spanId: t.spanId, sampled: t.sampled } : undefined; } });
          telemetry.sink = otel.sink; owned.add("otel", () => otel.shutdown());
        }
        await readiness.probeNow(); owned.add("probes", () => readiness.stop()); readiness.start();
        await new Promise<void>((ok, no) => {
          const failed = (e: NodeJS.ErrnoException): void => no(new StartupError(`cannot listen on ${host}:${port}: ${e.code === "EADDRINUSE" ? "the address is already in use" : e.code ?? e.message}\nnothing was started`, []));
          server.once("error", failed);
          server.listen(port, host, () => { server.off("error", failed); ok(); });
        });
        await runHooks();
        telemetry.state = "ready"; // only now: everything is up
      } catch (e) { await close(); throw e; }
      const at = (server.address() as AddressInfo).port;
      log("info", "orchestrator listening", { component: "http", host, port: at, routes: routes.length, modules: modules.length, tls: !!tls, mutualTls: tls?.requestCert === true });
      return `${tls ? "https" : "http"}://${host === "0.0.0.0" ? "127.0.0.1" : host}:${at}`;
    },
  };
}

/** The whole life of the process: starts, serves until SIGTERM or Ctrl+C, ends with a code. What `src/main.ts` calls. */
export async function startOrchestrator(o: OrchestratorOptions): Promise<void> {
  try {
    const orchestrator = await createOrchestrator(o);
    shutdownOnSignals(orchestrator);
    await orchestrator.listen();
  } catch (e) {
    log("error", "startup failed", { component: "startup", error: (e as Error).message, ...(e instanceof StartupError ? { diagnostics: e.diagnostics.map((d) => d.code) } : describeError(e, true)) });
    process.exit(1);
  }
}
