import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, join } from "node:path";
import { Module, type DynamicModule, type LoggerService, type Type } from "@nestjs/common";
import { ModulesContainer, NestFactory } from "@nestjs/core";
import { ExpressAdapter, type NestExpressApplication } from "@nestjs/platform-express";
import { getDataSourceToken, TypeOrmModule } from "@nestjs/typeorm";
import type { DataSource } from "typeorm";
import { runInSecurityContext, SecurityRuntime } from "@pso/security";
import { buildProblem, clientAddress, configureLogging, describeError, isActionResult, LocalRateLimiter, log, PROBLEM_CONTENT_TYPE, Readiness, shutdownOnSignals, StartupError, traceContextFrom, UpstreamClient } from "@pso/http";
import { AccessGuard, undeclaredRoutes, unmatchedRequest } from "./access.ts";
import { runWithServiceRequest, type ServiceRequest } from "./context.ts";
import { prepareDatabase, usesDatabase } from "./database.ts";
import { BodyInterceptor, DtoPipe } from "./input.ts";
import { Metrics } from "./metrics.ts";
import { ProblemFilter, sendProblem } from "./problems.ts";
import { loadServiceSettings, type ServiceSettings } from "./settings.ts";
import { loadUpstreamServices, ServiceUpstreamClient } from "./upstream.ts";

type ModuleRef = Type<unknown> | DynamicModule;
export interface ServiceOptions {
  /** the modules of the service (src/modules/index.ts) */
  modules: readonly ModuleRef[];
  /** the service's directory: its `migrations` folder and its default name (default: the working directory) */
  projectDir?: string;
  /** the configuration (default: process.env) */
  env?: NodeJS.ProcessEnv;
}
/** How the Nest application is made, and whether a real database is behind it. Tests replace both (see @pso/nestjs/testing). */
export interface ServiceHost {
  create(root: DynamicModule, adapter: ExpressAdapter, options: Record<string, unknown>): Promise<NestExpressApplication>;
  database: boolean;
}

export interface PsoNestService {
  readonly app: NestExpressApplication;
  readonly settings: ServiceSettings;
  /** Starts to accept requests; returns the address, such as http://127.0.0.1:8080 */
  listen(): Promise<string>;
  /** Stops accepting, lets the running requests finish (5 s), then releases the database and the rest. */
  close(): Promise<void>;
  readonly shutdown: { graceMs: number; cleanupMs: number; deadlineMs: number };
}

class PsoRootModule {}
Module({})(PsoRootModule);

const SECURITY_HEADERS = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "cache-control": "no-store" } as const;
const PROBES = new Set(["/health/live", "/health/ready", "/metrics"]);

/**
 * Express, answering the explicit results of @pso/http (`created`, `noContent`, `withStatus`). A `Location` that is not absolute
 * ("products/1") is completed with the service's prefix.
 */
class PsoExpressAdapter extends ExpressAdapter {
  private readonly prefix: string;
  constructor(prefix: string) { super(); this.prefix = prefix; }
  override reply(response: ServerResponse, body: unknown, statusCode?: number): unknown {
    if (!isActionResult(body)) return super.reply(response, body, statusCode) as unknown;
    for (const [k, v] of Object.entries(body.headers)) response.setHeader(k, k === "location" && !/^(\/|[a-z][a-z0-9+.-]*:)/i.test(v) ? `${this.prefix}/${v}` : v);
    return super.reply(response, body.body, body.status) as unknown;
  }
}

/** Nest's own messages, through the PSO logger (its level, its format, its redaction). The start-up inventory is `debug`. */
const nestLogger: LoggerService = {
  log: (m: unknown, ...p: unknown[]) => log("debug", String(m), { component: "nest", context: p.at(-1) }),
  debug: (m: unknown) => log("debug", String(m), { component: "nest" }), verbose: (m: unknown) => log("trace", String(m), { component: "nest" }),
  warn: (m: unknown) => log("warn", String(m), { component: "nest" }), error: (m: unknown) => log("error", String(m), { component: "nest" }), fatal: (m: unknown) => log("fatal", String(m), { component: "nest" }),
};
const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(body));
};
/** The security runtime logs JSON lines; they go through the same logger as everything else. */
function securityLine(line: string): void {
  try { const { ts: _ts, level, msg, ...rest } = JSON.parse(line) as Record<string, unknown>; log(String(level ?? "info"), String(msg ?? ""), rest); } catch { log("info", line.slice(0, 500), { component: "security" }); }
}

export const NEST_HOST: ServiceHost = {
  create: (root, adapter, options) => NestFactory.create<NestExpressApplication>(root, adapter, options),
  database: true,
};

/** Builds the service: configuration, security, database and migrations, routes. Anything wrong is a StartupError and nothing listens. */
export async function createService(o: ServiceOptions, host: ServiceHost = NEST_HOST): Promise<PsoNestService> {
  const env = o.env ?? process.env, projectDir = o.projectDir ?? process.cwd();
  const s = loadServiceSettings(env, basename(projectDir));
  try { configureLogging({ ...env, PSO_LOG_FORMAT: env["PSO_LOG_FORMAT"] === "text" ? "pretty" : env["PSO_LOG_FORMAT"] || undefined }); }
  catch (e) { throw new StartupError(`${(e as Error).message}\nnothing was started`, []); }
  log("info", "starting service", { component: "startup", service: s.service, environment: s.environment, runtime: "nestjs", node: process.version });

  const release: Array<() => unknown> = [];
  const releaseAll = async (): Promise<void> => { for (const f of release.splice(0).reverse()) try { await f(); } catch (e) { log("warn", "a resource was not released", { component: "lifecycle", ...describeError(e, false) }); } };
  try {
    let security: SecurityRuntime | undefined;
    if (s.authentication) {
      security = await SecurityRuntime.initialize({ projectDir, environment: s.environment, register: false, sink: securityLine, env: {
        ...env, PSO_CFG_security__authentication__rolesClaim: env["PSO_JWT_ROLES_CLAIM"] || "roles", PSO_CFG_security__authentication__clockToleranceSeconds: env["PSO_JWT_CLOCK_SKEW_SECONDS"] || "30",
      } });
      release.push(() => security?.close());
    } else log("warn", "PSO_JWT_* is not configured: every request that needs a caller is refused with 401", { component: "security" });
    // the infrastructure engine gives every service the collector's address: it is said once, never silently ignored
    if (Object.keys(env).some((k) => /^OTEL_EXPORTER_OTLP_.*ENDPOINT$/.test(k) && env[k]?.trim())) log("warn", "OTEL_EXPORTER_OTLP_*: the export over OTLP is not available in the experimental NestJS runtime; nothing is exported (/metrics and the logs are served)", { component: "telemetry" });
    const upstreams = loadUpstreamServices(env, projectDir);

    const db = s.database;
    // a service without a database (--template empty): nothing connects, and there is no DataSource to inject
    const withDatabase = host.database && usesDatabase(env, join(projectDir, "migrations"));
    const ssl = withDatabase ? (await prepareDatabase(db, join(projectDir, "migrations"))).ssl : false;
    const root: DynamicModule = {
      module: PsoRootModule, global: true,
      imports: [
        // the schema belongs to the SQL migrations: TypeORM never creates or changes a table
        ...(host.database && !withDatabase ? [] : [TypeOrmModule.forRoot({ type: "postgres", host: db.host, port: db.port, database: db.name, username: db.user, password: db.password, ssl: ssl as never, autoLoadEntities: true, synchronize: false, migrationsRun: false, logging: false, retryAttempts: 1, extra: { max: db.poolSize } })]),
        ...o.modules,
      ],
      providers: [{ provide: UpstreamClient, useValue: new ServiceUpstreamClient(upstreams, s.limits) }], exports: [UpstreamClient],
    };
    const adapter = new PsoExpressAdapter(s.prefix);
    const app = await host.create(root, adapter, {
      bodyParser: false, abortOnError: false, logger: nestLogger,
      ...(s.tls ? { httpsOptions: { cert: s.tls.cert, key: s.tls.key, ...(s.tls.ca ? { ca: s.tls.ca } : {}), requestCert: s.tls.requestCert, rejectUnauthorized: s.tls.requestCert, minVersion: "TLSv1.2" } } : {}),
    });
    release.push(() => app.close());

    const controllers = new Set([...app.get(ModulesContainer).values()].flatMap((m) => [...m.controllers.values()]).map((c) => c.metatype).filter((c): c is new () => object => typeof c === "function"));
    const problems = undeclaredRoutes(controllers);
    if (problems.length) throw new StartupError(`routes without a safe declaration:\n - ${problems.join("\n - ")}\nnothing was started`, problems.map((message) => ({ code: "PSO_ROUTE_ACCESS", severity: "error" as const, message })));

    let state: "starting" | "ready" | "draining" = "starting";
    const readiness = new Readiness({ state: () => state, onChange: (name, r) => log(r.status === "UP" ? "info" : "error", "dependency status", { component: "readiness", dependency: name, status: r.status }) });
    if (withDatabase) {
      const source = app.get<DataSource>(getDataSourceToken());
      readiness.add({ name: "database", required: true, probe: async () => { await source.query("SELECT 1"); return { up: true }; } });
    }
    release.push(() => readiness.stop());

    const metrics = new Metrics(s.service);
    const limiter = new LocalRateLimiter(10_000);
    const guard = new AccessGuard(security);
    const express = app.getHttpAdapter().getInstance() as { disable(k: string): void; set(k: string, v: unknown): void; router: { stack: Array<{ route?: { methods: Record<string, boolean> }; match(p: string): boolean }> } };
    express.disable("x-powered-by"); express.set("etag", false); express.set("query parser", "simple");

    // 1. the request itself: its identity, the headers of every answer, the access log. Each request has its own security context
    app.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
      const incoming = req.headers[s.correlationHeader];
      const correlationId = typeof incoming === "string" && /^[A-Za-z0-9._-]{8,64}$/.test(incoming) ? incoming : randomUUID();
      const current: ServiceRequest = { correlationId, trace: traceContextFrom(req.headers["traceparent"] as string | undefined), req, res };
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
      res.setHeader(s.correlationHeader, correlationId);
      const path = (req.url ?? "/").split("?")[0]!, method = req.method ?? "GET", started = performance.now();
      res.once("close", () => {
        const seconds = (performance.now() - started) / 1000, status = res.writableFinished ? res.statusCode : 499;
        metrics.request(method, current.route ?? (PROBES.has(path) ? path : "(unmatched)"), status, seconds);
        if (!PROBES.has(path)) log("info", "request", { component: "http", method, path, status, durationMs: Math.round(seconds * 10_000) / 10, correlationId, traceId: current.trace.traceId });
      });
      runInSecurityContext(() => runWithServiceRequest(current, next));
    });
    // 2. the probes: outside the prefix, never limited, never behind a token
    app.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
      const path = (req.url ?? "/").split("?")[0]!;
      if (!PROBES.has(path)) {
        if (state === "draining") return sendProblem(req, res, 503, "server_busy", { headers: { "retry-after": "1", connection: "close" } });
        return next();
      }
      if (req.method !== "GET" && req.method !== "HEAD") return sendProblem(req, res, 405, "method_not_allowed", { headers: { allow: "GET, HEAD" } });
      if (path === "/health/live") return json(res, 200, { status: "UP" });
      if (path === "/metrics") { res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" }); res.end(metrics.render()); return; }
      const r = readiness.report();
      const body = { status: r.status, ...(Object.keys(r.checks).length ? { checks: r.checks } : {}) };
      if (r.status === "UP") json(res, 200, body); else json(res, 503, { ...body, state: r.state }, { "retry-after": "5" });
    });
    // 3. the listed origins only (none by default); a preflight carries no token, so it is answered before authentication
    if (s.corsOrigins.length) app.enableCors({ origin: s.corsOrigins, methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"], allowedHeaders: ["authorization", "content-type", s.correlationHeader], exposedHeaders: [s.correlationHeader, "location", "retry-after"], maxAge: 600 });
    // 4. the rate limit, per client address
    if (s.rateLimit.enabled) app.use(async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
      const d = await limiter.check(`ip:${clientAddress(req, s.rateLimit.trusted)}`, s.rateLimit.policy);
      if (d.allowed) return next();
      sendProblem(req, res, 429, "too_many_requests", { headers: { "retry-after": String(d.retryAfterSeconds), "ratelimit-limit": String(d.limit) } });
    });
    // 5. Nest: the guard decides access, then the body is read and validated, then the controller runs
    const others = (path: string): string[] => [...new Set(express.router.stack.filter((l) => l.route && l.match(path)).flatMap((l) => Object.keys(l.route!.methods).map((m) => m.toUpperCase())))].filter((m) => m !== "_ALL");
    app.useGlobalGuards(guard);
    app.useGlobalInterceptors(new BodyInterceptor(s.limits.maxBodyBytes));
    app.useGlobalPipes(new DtoPipe());
    const unmatched = unmatchedRequest(guard, others, (req, res, status, kind, headers) => sendProblem(req, res, status, kind, headers ? { headers } : {}));
    app.useGlobalFilters(new ProblemFilter({ details: !s.production, unmatched }));
    if (s.prefix) app.setGlobalPrefix(s.prefix.slice(1));
    await app.init();
    // outside the prefix no handler of Nest's exists: the same answer, never Express's own page
    app.use((req: IncomingMessage, res: ServerResponse) => void unmatched(req, res));

    const server = app.getHttpServer() as Server;
    server.headersTimeout = s.limits.headersTimeoutMs; server.requestTimeout = s.limits.requestTimeoutMs; server.keepAliveTimeout = s.limits.keepAliveTimeoutMs; server.maxConnections = s.limits.maxConnections;
    server.on("clientError", (e: NodeJS.ErrnoException, socket) => { // malformed or oversized headers: an answer, not a silent drop
      if (!socket.writable) { socket.destroy(); return; }
      const overflow = e.code === "HPE_HEADER_OVERFLOW", status = overflow ? 431 : 400;
      const body = JSON.stringify(buildProblem(status, overflow ? "header_fields_too_large" : "bad_request", { correlationId: randomUUID() }));
      socket.end(`HTTP/1.1 ${status} ${overflow ? "Request Header Fields Too Large" : "Bad Request"}\r\ncontent-type: ${PROBLEM_CONTENT_TYPE}\r\nconnection: close\r\ncache-control: no-store\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    });

    const shutdown = { graceMs: 5000, cleanupMs: 10_000, deadlineMs: 16_000 };
    let closing: Promise<void> | undefined;
    return {
      app, settings: s, shutdown,
      async listen() {
        await readiness.probeNow(); readiness.start();
        await new Promise<void>((ok, no) => { server.once("error", no); server.listen(s.port, s.host, () => { server.off("error", no); ok(); }); });
        state = "ready";
        const { port } = server.address() as AddressInfo;
        log("info", "service ready", { component: "startup", service: s.service, host: s.host, port, prefix: s.prefix || "/", tls: !!s.tls, mutualTls: s.tls?.requestCert === true });
        return `${s.tls ? "https" : "http"}://${s.host === "0.0.0.0" ? "127.0.0.1" : s.host}:${port}`;
      },
      close: () => (closing ??= (async () => {
        state = "draining";
        if (server.listening) {
          const closed = new Promise<void>((ok) => { server.close(() => ok()); });
          server.closeIdleConnections();
          const cut = setTimeout(() => server.closeAllConnections(), shutdown.graceMs);
          await closed; clearTimeout(cut);
        }
        await releaseAll();
      })()),
    };
  } catch (e) { await releaseAll(); throw e; }
}

/** The whole life of the process: starts the service, serves until SIGTERM or Ctrl+C, ends with a code. What `src/main.ts` calls. */
export async function startService(o: ServiceOptions): Promise<void> {
  try {
    const service = await createService(o);
    shutdownOnSignals(service);
    await service.listen().catch(async (e: unknown) => { await service.close(); throw e; });
  } catch (e) {
    const known = e instanceof StartupError || /^PSO|Security/.test((e as Error).name ?? "");
    log("fatal", known ? (e as Error).message : "the service could not start", { component: "startup", ...(known ? {} : describeError(e, true)) });
    process.exit(1);
  }
}
