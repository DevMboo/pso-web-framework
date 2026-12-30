import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { BlockList, isIP, type AddressInfo } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream";
import { Module, StreamableFile, VersioningType, type DynamicModule, type LoggerService } from "@nestjs/common";
import { ModuleRef, NestFactory } from "@nestjs/core";
import { ExpressAdapter, type NestExpressApplication } from "@nestjs/platform-express";
import { detectNodeStructure, findWorkspaceRoot, nodeLayout, WORKSPACE_FILE, type ActiveRoute } from "@pso/core";
import { runInSecurityContext, SecurityConfigError, SecurityInitError, SecurityRuntime, type JwksDeps } from "@pso/security";
import {
  buildProblem, checkDeclaration, checkProjectConfig, clientAddress, configureLogging, describeError, effectiveEnv, isActionResult, isDto, loadDiagnostics, loadHttpLimits, loadOtlp,
  loadRateLimitConfig, loadSecretFiles, LocalRateLimiter, log, OwnedResources, PROBLEM_CONTENT_TYPE, Readiness, RedisRateLimiter, shutdownOnSignals, StartupError, startOtel, Telemetry, tokenMatches, traceContextFrom,
  traceparentOf, UpstreamClient, validatorsOf, type FieldValidator, type HttpLimits, type OnReady, type OnShutdown, type OtelRuntime,
} from "@pso/http";
import { rateHeaders, rateRefusal, RouteGuard, RouteInterceptor, type RateLimiting } from "./access.ts";
import { installJwtGuard, loadComponents } from "./components.ts";
import { currentOrchestratorRequest, runWithRequest, type OrchestratorRequest } from "./context.ts";
import { DtoPipe } from "./input.ts";
import { applyRoutes, byPrecedence, loadModel, modulesRootOf, nestModules, parametersOf, routeMatcher, type Ctor } from "./model.ts";
import { ProblemFilter, sendProblem } from "./problems.ts";
import { prepareMessaging, usesChannels } from "./messaging.ts";
import { refuse } from "./start-error.ts";
import { Uploads } from "./uploads.ts";
import { isDownload } from "./relay.ts";
import { loadUpstreamServices, NestUpstreamClient } from "./upstream.ts";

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
  /** test hook: dependencies of the key provider (resolver, clock) */
  securityDeps?: JwksDeps;
}
/** How the Nest application is made. Tests replace providers here (see @pso/nestjs/testing). */
export type CreateNest = (root: DynamicModule, adapter: ExpressAdapter, options: Record<string, unknown>) => Promise<NestExpressApplication>;

export interface PsoNestOrchestrator {
  readonly app: NestExpressApplication;
  /** the routes of ROUTES.pso.ts that passed validation: the only ones that exist */
  readonly routes: readonly ActiveRoute[];
  /** Starts to accept requests; returns the address, such as http://127.0.0.1:3000 */
  listen(): Promise<string>;
  /** Stops accepting, lets the running requests finish, then releases everything. Idempotent. */
  close(): Promise<void>;
  readonly shutdown: { graceMs: number; cleanupMs: number; deadlineMs: number };
}

class PsoRootModule {}
Module({})(PsoRootModule);

type Listener = (req: IncomingMessage, res: ServerResponse) => void;
type Tls = { cert: Buffer; key: Buffer; ca?: Buffer; requestCert?: boolean; rejectUnauthorized?: boolean };

/** Express, with the server limits of PSO, and answers written as the PSO orchestrator writes them. */
class PsoExpressAdapter extends ExpressAdapter {
  private readonly make: (handler: Listener) => Server;
  constructor(make: (handler: Listener) => Server) { super(); this.make = make; }
  override initHttpServer(): void { this.httpServer = this.make(this.getInstance<Listener>()) as never; }
  override reply(res: ServerResponse, body: unknown, statusCode?: number): unknown {
    if (res.headersSent) return undefined;
    if (body instanceof StreamableFile) return super.reply(res, body, statusCode) as unknown;
    if (isDownload(body)) { res.writeHead(body.status, body.headers); pipeline(body.stream, res, () => undefined); return undefined; }
    const explicit = isActionResult(body), status = explicit ? body.status : (statusCode ?? res.statusCode), value = explicit ? body.body : body;
    if (explicit) for (const [k, v] of Object.entries(body.headers)) res.setHeader(k, v);
    if (status === 204 || status === 304) { res.writeHead(status); res.end(); return undefined; }
    const data = JSON.stringify(value === undefined ? null : value);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(data) });
    res.end(data);
    return undefined;
  }
}

/** Nest's own messages, through the PSO logger (its level, its format, its redaction). The start-up inventory is `debug`. */
const nestLogger: LoggerService = {
  log: (m: unknown, ...p: unknown[]) => log("debug", String(m), { component: "nest", context: p.at(-1) }),
  debug: (m: unknown) => log("debug", String(m), { component: "nest" }), verbose: (m: unknown) => log("trace", String(m), { component: "nest" }),
  warn: (m: unknown) => log("warn", String(m), { component: "nest" }), error: (m: unknown) => log("error", String(m), { component: "nest" }), fatal: (m: unknown) => log("error", String(m), { component: "nest" }),
};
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

/** Parameters are checked before the first request. A body that is not a DTO would reach the services unchecked; a DTO rule that cannot run would only fail with the first request. */
function checkBodies(modules: ReturnType<typeof loadModel>["modules"], routes: readonly ActiveRoute[]): void {
  const issues: Array<{ code: string; message: string }> = [];
  for (const r of routes) {
    const def = modules.find((m) => m.model.dir === r.module)?.def, c = ((def?.controllers ?? []) as Ctor[]).find((x) => x.name === r.controller)!, at = `${r.controller}.${r.action}`;
    // @Body(), @Param()... of @pso/http mean nothing to NestJS: the action would receive undefined
    if (Reflect.getMetadata("pso:params", c.prototype as object, r.action) !== undefined) issues.push({ code: "PSO_NESTJS_PARAMETER", message: `${at} uses a parameter decorator of @pso/http or @pso/security: import it from @nestjs/common (CurrentPrincipal from @pso/nestjs)` });
    for (const p of parametersOf(c, r.action).filter((x) => x.body)) {
      if (p.name !== undefined) issues.push({ code: "PSO_DTO_REQUIRED", message: `${at} reads one member of the body: declare the whole body as a DTO, so unknown members are refused` });
      else if (!isDto(p.type)) issues.push({ code: "PSO_DTO_REQUIRED", message: `${at} has a @Body() whose type is not a class with @Dto() (import the class itself, not with "import type")` });
      else {
        for (const d of checkDeclaration(p.type as Ctor)) issues.push({ code: "PSO_DTO_INVALID", message: `${at}: ${d}` });
        for (const v of validatorsOf(p.type as Ctor)) if (!(def?.providers ?? []).includes(v)) issues.push({ code: "PSO_DTO_VALIDATOR_UNREGISTERED", message: `${at}: validator ${v.name} must be listed in the providers of module "${r.module}"` });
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

const RELEASE_ORDER = ["hooks", "probes", "channels", "dispatch", "rate-limit", "nest", "security", "otel", "http"];
const HEADERS = { "x-content-type-options": "nosniff", "cache-control": "no-store", "content-security-policy": "default-src 'none'; frame-ancestors 'none'" } as const;
const pathOf = (req: IncomingMessage): string => (req.url ?? "/").split("?")[0]!;

/**
 * Builds the orchestrator: configuration, services, MODULE.pso.ts and ROUTES.pso.ts, security, NestJS. Anything wrong is a StartupError:
 * what was acquired is released, no route is active and nothing listens.
 */
export async function createOrchestrator(o: OrchestratorOptions, create: CreateNest = (root, adapter, options) => NestFactory.create<NestExpressApplication>(root, adapter, options)): Promise<PsoNestOrchestrator> {
  const owned = new OwnedResources();
  try { return await build(o, create, owned); }
  catch (e) { await owned.releaseAll(); throw e; }
}

async function build(o: OrchestratorOptions, create: CreateNest, owned: OwnedResources): Promise<PsoNestOrchestrator> {
  const env = o.env ?? process.env, appDir = resolve(o.appDir), projectDir = o.projectDir ?? dirname(appDir);
  const environment = env["PSO_ENV"] ?? env["NODE_ENV"] ?? "development";
  let eff: NodeJS.ProcessEnv, limits: HttpLimits;
  try {
    loadSecretFiles(env); // secrets mounted as files become variables first
    eff = effectiveEnv(env, projectDir); limits = loadHttpLimits(eff); configureLogging(eff);
    for (const w of checkProjectConfig(env, projectDir).warnings) log("warn", "unknown configuration key ignored", { component: "config", code: w.code, detail: w.message, source: w.file });
  } catch (e) { return refuse("invalid configuration", [{ code: "PSO_CONFIG_INVALID_VALUE", message: (e as Error).message }]); }
  const service = nameOf(projectDir, env), port = whole(env, "PORT", o.port ?? 3000, 0, 65_535), host = o.host ?? env["HOST"] ?? "127.0.0.1";
  log("info", "starting orchestrator", { component: "startup", service, environment, framework: "nestjs", node: process.version });
  const shutdown = (() => { const graceMs = whole(eff, "PSO_SHUTDOWN_GRACE_MS", 5000, 0, 300_000), cleanupMs = whole(eff, "PSO_SHUTDOWN_CLEANUP_MS", 10_000, 1000, 120_000); return { graceMs, cleanupMs, deadlineMs: graceMs + cleanupMs + 1000 }; })();
  const tls = inboundTls(env);

  const telemetry = new Telemetry(service);
  const upstreams = loadUpstreamServices(env, projectDir, o.workspaceFile ?? env["PSO_WORKSPACE"] ?? workspaceOf(projectDir));
  telemetry.externals.upstreamCircuits = () => Object.fromEntries([...upstreams].flatMap(([n, t]) => (t.breaker ? [[n, t.breaker.snapshot()] as const] : [])));

  // ---- what exists: the declarations, checked by the validator of the PSO orchestrator ----
  const structure = detectNodeStructure(appDir), layout = nodeLayout("modular"), modulesRoot = modulesRootOf(appDir, layout.modulesDir);
  if (structure.problems.length || structure.structure !== "modular") refuse("the application structure is not valid", (structure.problems.length ? structure.problems : ["a NestJS orchestrator uses the modular structure (src/.app and src/modules)"]).map((message) => ({ code: "PSO_STRUCTURE_MIXED", message })));
  const components = loadComponents(appDir, modulesRoot, layout);
  const custom = installJwtGuard(components.guards, projectDir, env, environment);
  const model = loadModel(modulesRoot, layout.modulesDir, layout.routesFile, { guards: new Set(components.guards.keys()), middleware: new Set(components.middleware.keys()), filters: new Set(components.filters.keys()), interceptors: new Set(components.interceptors.keys()) });
  if (!model.ok) {
    for (const d of model.diagnostics) log("error", d.message.split("\n")[0]!, { code: d.code, file: d.file, detail: d.message });
    throw new StartupError(`route validation failed (${model.diagnostics.length} diagnostic(s)); no route was activated`, model.diagnostics);
  }
  const { modules, routes } = model;
  checkBodies(modules, routes);
  const missing = new Map<string, string[]>();
  for (const r of routes) for (const name of [...(r.service ? [r.service] : []), ...(r.services ?? [])]) if (!upstreams.has(name)) missing.set(name, [...(missing.get(name) ?? []), `${r.method} ${r.path}`]);
  for (const [name, at] of missing) log("warn", "routes call a service that is not registered: they answer 502 until it is", { component: "upstream", service: name, routes: at });

  // ---- security: configuration and keys, before anything listens ----
  let security: SecurityRuntime | undefined;
  if (routes.some((r) => r.guards.includes("jwt")) || usesChannels(modules)) {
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

  const messaging = await prepareMessaging({ appDir, projectDir, service, environment, env, effective: eff, modules, owned, telemetry });

  // ---- NestJS: controllers and dependency injection ----
  applyRoutes(modules, routes);
  const root: DynamicModule = { module: PsoRootModule, global: true, imports: nestModules(modules), providers: [{ provide: UpstreamClient, useValue: new NestUpstreamClient(upstreams, limits, telemetry, forward) }, ...messaging.given.map(([provide, useValue]) => ({ provide, useValue }))], exports: [UpstreamClient, ...messaging.given.map(([c]) => c)] };
  const checkMs = Math.max(100, Math.min(1000, Math.floor(limits.headersTimeoutMs / 2)));
  const serverOptions = { maxHeaderSize: limits.maxHeaderBytes, connectionsCheckingInterval: checkMs };
  const waiting = new Set<object>(); // accepted connections whose first request has not arrived yet: a drain gives them a moment
  let inFlight = 0, draining = false;
  const uploads = new Uploads(limits);
  const adapter = new PsoExpressAdapter((express) => {
    const listener: Listener = (req, res) => { waiting.delete(req.socket); runInSecurityContext(() => express(req, res)); };
    return tls ? createHttpsServer({ ...serverOptions, minVersion: "TLSv1.2", ...tls }, listener) as unknown as Server : createServer(serverOptions, listener);
  });
  let app: NestExpressApplication;
  try { app = await create(root, adapter, { bodyParser: false, abortOnError: false, logger: nestLogger }); }
  catch (e) { return refuse("the NestJS application could not be created", [{ code: "PSO_NESTJS_CREATE", message: (e as Error).message.split("\n")[0]! }]); }
  owned.add("nest", () => app.close());

  const express = adapter.getInstance<{ disable(k: string): void; set(k: string, v: unknown): void; router: { stack: Array<{ route?: { path: string } }> } }>();
  express.disable("x-powered-by"); express.set("etag", false); express.set("query parser", "simple");

  let readyState: "waiting" | "done" = "waiting";
  const readiness = new Readiness({
    intervalMs: whole(eff, "PSO_READINESS_INTERVAL_MS", 5000, 250, 300_000), timeoutMs: whole(eff, "PSO_READINESS_TIMEOUT_MS", 2000, 50, 60_000), state: () => telemetry.state,
    onChange: (name, r) => log(r.status === "UP" ? "info" : r.required ? "error" : "warn", r.status === "UP" ? "dependency available" : "dependency unavailable", { component: "readiness", dependency: name, required: r.required, ...(r.detail ? { detail: r.detail } : {}) }),
  });
  const optional = new Set((eff["PSO_READINESS_OPTIONAL"] ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  if (rate.limiter?.health) { const l = rate.limiter; readiness.add({ name: "rateLimit", required: rate.config.onFailure === "closed" && !optional.has("ratelimit"), probe: () => l.health!() }); }
  telemetry.externals.readiness = () => ({ status: readiness.report().status });
  const matcher = routeMatcher(routes);

  // 1. the request itself: its identity, the headers of every answer, the access log, the load the process accepts
  app.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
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
        return void adapter.reply(res, telemetry.snapshot(), 200);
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
  });
  // 2. the probes, never limited; then the rate limit of the address; then ROUTES.pso.ts: what it does not declare does not exist
  app.use((req: IncomingMessage, res: ServerResponse, next: (e?: unknown) => void) => {
    const path = pathOf(req), current = currentOrchestratorRequest()!;
    if (req.method === "GET" && path === "/health/live") return void adapter.reply(res, { status: "UP" }, 200);
    if (req.method === "GET" && path === "/health/ready") {
      const r = readiness.report(), body = { status: r.status, upstreams: upstreams.size, ...(Object.keys(r.checks).length ? { checks: r.checks } : {}) };
      if (r.status !== "UP") res.setHeader("retry-after", "5");
      return void adapter.reply(res, r.status === "UP" ? body : { ...body, state: r.state }, r.status === "UP" ? 200 : 503);
    }
    void (async () => {
      if (rate.limiter && rate.config.enabled) {
        const d = await rate.limiter.check(`ip:${clientAddress(req, rate.trusted)}`, rate.config.policy);
        if (!d.allowed) { const e = rateRefusal(d); return sendProblem(req, res, e.status, e.message, { headers: e.headers }); }
        if (d.remaining >= 0) for (const [k, v] of Object.entries(rateHeaders(d))) res.setHeader(k, v);
      }
      const route = matcher.match(req.method ?? "GET", path);
      if (!route) return sendProblem(req, res, 404, "not_found");
      current.route = route;
      next();
    })().catch((e: unknown) => { log("error", "unhandled error outside the request pipeline", { component: "http", correlationId: current.correlationId, ...describeError(e, false) }); sendProblem(req, res, 500, "internal_error"); });
  });

  const wantsDetails = /^(true|1|yes)$/i.test((eff["PSO_LOG_ERROR_DETAILS"] ?? "").trim());
  if (wantsDetails && environment === "production") log("warn", "logging.errorDetails is ignored in production", { component: "config" });
  const ref = app.get(ModuleRef, { strict: false });
  // the consumers of src/dispatch belong to no module: like in the PSO orchestrator, they may use the providers of all of them
  const outside = new Map<Ctor, unknown>();
  const instance = (c: Ctor, chain: readonly Ctor[] = []): unknown => {
    try { return ref.get(c, { strict: false }); } catch { /* not a provider of a module */ }
    if (outside.has(c)) return outside.get(c);
    if (typeof c !== "function" || chain.includes(c)) return refuse("dependency injection failed", [{ code: chain.includes(c) ? "PSO_DI_CYCLE" : "PSO_DI_UNRESOLVED", message: `${chain.map((x) => x.name).join(" -> ")}: ${chain.includes(c) ? "circular dependency" : "a constructor parameter has no class (an interface, or \"import type\")"}` }]);
    const made = new c(...((Reflect.getMetadata("design:paramtypes", c) ?? []) as Ctor[]).map((d) => instance(d, [...chain, c])));
    outside.set(c, made);
    return made;
  };
  app.useGlobalGuards(new RouteGuard(components, security, rate));
  app.useGlobalInterceptors(new RouteInterceptor(components, limits.maxBodyBytes, uploads));
  app.useGlobalPipes(new DtoPipe((v) => ref.get<FieldValidator>(v as Ctor, { strict: false })));
  app.useGlobalFilters(new ProblemFilter(components, wantsDetails && environment !== "production"));
  if (routes.some((r) => r.version)) app.enableVersioning({ type: VersioningType.URI, prefix: "v" });
  await app.init();
  // Express runs the first route that matches: the same precedence as the matcher above, whatever order the controllers list them in
  const { stack } = express.router, slots = stack.flatMap((l, i) => (l.route ? [i] : []));
  const sorted = byPrecedence(slots.map((i) => stack[i]!), (l) => l.route!.path);
  slots.forEach((i, n) => { stack[i] = sorted[n]!; });
  app.use((req: IncomingMessage, res: ServerResponse) => sendProblem(req, res, 404, "not_found"));

  const server = app.getHttpServer() as Server;
  server.maxConnections = limits.maxConnections; server.headersTimeout = limits.headersTimeoutMs; server.requestTimeout = limits.requestTimeoutMs; server.keepAliveTimeout = limits.keepAliveTimeoutMs;
  server.on("connection", (s) => { waiting.add(s); s.once("close", () => { waiting.delete(s); }); });
  server.on("clientError", (e: NodeJS.ErrnoException, socket) => { // malformed or oversized headers: an answer, not a silent drop
    if (!socket.writable) { socket.destroy(); return; }
    const big = e.code === "HPE_HEADER_OVERFLOW", body = JSON.stringify(buildProblem(big ? 431 : 400, big ? "header_fields_too_large" : "bad_request", { correlationId: randomUUID() }));
    socket.end(`HTTP/1.1 ${big ? "431 Request Header Fields Too Large" : "400 Bad Request"}\r\ncontent-type: ${PROBLEM_CONTENT_TYPE}\r\nconnection: close\r\ncache-control: no-store\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  });
  if (messaging.realtime) server.on("upgrade", (req: IncomingMessage) => { waiting.delete(req.socket); });
  let stopped: Promise<void> | undefined;
  const stopListening = (): Promise<void> => (stopped ??= new Promise((ok) => { server.close(() => ok()); }));
  owned.add("http", async () => { const done = stopListening(); server.closeAllConnections(); await done; });

  // providers with onReady / onShutdown, in the order the modules declare them (the hooks of the PSO orchestrator)
  const hooks = modules.flatMap((m) => ((m.def?.providers ?? []) as Ctor[]).map((p) => ({ name: p.name, instance: ref.get<Partial<OnReady & OnShutdown>>(p, { strict: false }) }))).filter((h) => typeof h.instance?.onReady === "function" || typeof h.instance?.onShutdown === "function");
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
        let otel: OtelRuntime | undefined;
        if (otlp) {
          otel = await startOtel(otlp, telemetry, { currentTrace: () => { const t = currentOrchestratorRequest()?.trace; return t ? { traceId: t.traceId, spanId: t.spanId, sampled: t.sampled } : messaging.currentTrace(); } });
          const exporter = otel;
          telemetry.sink = exporter.sink; owned.add("otel", () => exporter.shutdown());
        }
        await messaging.start({ server, instance: (c) => instance(c as Ctor), guard: components.guards.get("jwt"), security, readiness, optional, otel, traces: otlp?.traces === true });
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
