import { test, after } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { createServer, type Server } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrap, loadOtlp, log, configureLogging, resetLogging, setLogSink, startOtel, Telemetry, type App } from "@pso/http";
// @ts-expect-error plain ESM script shared with the Java tests
import { sessionEnv } from "../../../support/scripts/dispatch-brokers.mjs";
import { tmp, unusedPort } from "./helpers.ts";
import { backlogOf, telemetryOf } from "../src/studio-data.ts";
import { backlogFromPrometheus, dispatchHealthOf, formatDispatchHealth } from "../src/dispatch-health.ts";

// OpenTelemetry LOGS export (official sdk-logs + exporter-logs-otlp-*) and the Dispatch backlog gauges (consumer lag, dead-letter depth),
// received by a real OTLP/HTTP endpoint. The last test runs the real orchestrator with a real Redis broker.

interface Hit { path: string; contentType: string; raw: Buffer }
async function collector(): Promise<{ port: number; hits: Hit[]; json(path: string): any[]; close(): Promise<void> }> {
  const hits: Hit[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => { hits.push({ path: req.url ?? "", contentType: String(req.headers["content-type"] ?? ""), raw: Buffer.concat(chunks) }); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as { port: number }).port, hits,
    json: (path) => hits.filter((h) => h.path === path).map((h) => JSON.parse(h.raw.toString("utf8"))),
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

type Attr = { key: string; value: { stringValue?: string; intValue?: string | number; boolValue?: boolean; doubleValue?: number; arrayValue?: unknown } };
type LogRec = { timeUnixNano: string; severityNumber: number; severityText: string; body: { stringValue: string }; attributes: Attr[]; traceId?: string; spanId?: string; flags?: number };
const records = (bodies: any[]): LogRec[] => bodies.flatMap((b) => b.resourceLogs.flatMap((r: any) => r.scopeLogs.flatMap((s: any) => s.logRecords as LogRec[])));
const attrs = (a: Attr[]) => Object.fromEntries(a.map((x) => [x.key, x.value.stringValue ?? x.value.boolValue ?? (x.value.intValue !== undefined ? Number(x.value.intValue) : x.value.doubleValue)]));
const gauges = (bodies: any[], name: string): Array<{ value: number; attrs: Record<string, unknown> }> => bodies.flatMap((b) => b.resourceMetrics.flatMap((r: any) => r.scopeMetrics.flatMap((s: any) => s.metrics.filter((m: any) => m.name === name).flatMap((m: any) => (m.gauge?.dataPoints ?? []).map((p: any) => ({ value: Number(p.asInt ?? p.asDouble), attrs: attrs(p.attributes ?? []) }))))));

const quiet = (): string[] => { const lines: string[] = []; configureLogging({ PSO_LOG_LEVEL: "debug", PSO_LOG_FORMAT: "json" }, false); setLogSink((l) => lines.push(l)); return lines; };
after(() => resetLogging());

test("PSO_OTEL_LOGS: opt-in, only true or false", () => {
  assert.equal(loadOtlp({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" }, "svc")!.logs, false, "off unless asked for");
  assert.equal(loadOtlp({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318", PSO_OTEL_LOGS: "true" }, "svc")!.logs, true);
  assert.throws(() => loadOtlp({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318", PSO_OTEL_LOGS: "yes" }, "svc"), /PSO_OTEL_LOGS must be "true" or "false"/);
  assert.equal(loadOtlp({ PSO_OTEL_LOGS: "true" }, "svc"), undefined, "no endpoint: nothing is exported at all");
});

test("logs are exported as OTLP log records: same redacted message and fields as the printed line, severity, trace and span ids", { timeout: 30_000 }, async () => {
  const col = await collector();
  const printed = quiet();
  let active: { traceId: string; spanId: string; sampled: boolean } | undefined;
  const otel = await startOtel({ endpoint: new URL(`http://127.0.0.1:${col.port}`), headers: { "x-api-key": "collector-secret" }, intervalMs: 60_000, traces: false, logs: true, serviceName: "logs-under-test", protocol: "http/json" }, new Telemetry("logs-under-test"), { currentTrace: () => active });
  try {
    active = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7", sampled: true };
    log("info", "order accepted", { component: "orders", correlationId: "c-1", orderId: 42, express: true, password: "hunter2", url: "postgres://app:dbpass@db:5432/x", nested: { token: "abc", items: [1, 2] } });
    active = undefined;
    log("error", "payment failed with Bearer abcdefghijklmnop", { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", error: Object.assign(new Error("card declined for user@example.com"), { code: "DECLINED" }) });
    log("warn", "no trace here", {});
    log("debug", "a debug line", {});
    log("trace", "below the level: neither printed nor exported", {});
    await otel.shutdown();
    const recs = records(col.json("/v1/logs"));
    assert.equal(recs.length, 4, `four records (got ${recs.map((r) => r.body.stringValue).join(" | ")})`);
    assert.equal(printed.length, 4, "the same four lines were printed");
    const [a, b, c, d] = ["order accepted", "payment failed", "no trace here", "a debug line"].map((m) => recs.find((r) => r.body.stringValue.startsWith(m))!);
    assert.deepEqual([a!.severityNumber, a!.severityText, b!.severityNumber, b!.severityText, c!.severityNumber, d!.severityNumber], [9, "INFO", 17, "ERROR", 13, 5]);
    assert.deepEqual([a!.traceId, a!.spanId], ["4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7"], "the request (or handler) the line was logged in");
    assert.deepEqual([b!.traceId, b!.spanId], ["0af7651916cd43dd8448eb211c80319c", "b7ad6b7169203331"], "ids written in the line itself");
    assert.ok(!c!.traceId || /^0*$/.test(c!.traceId), "no trace: no ids");
    const fa = attrs(a!.attributes);
    assert.deepEqual({ component: fa["component"], correlationId: fa["correlationId"], orderId: fa["orderId"], express: fa["express"], password: fa["password"] }, { component: "orders", correlationId: "c-1", orderId: 42, express: true, password: "[REDACTED]" });
    assert.equal(fa["url"], "postgres://[REDACTED]@db:5432/x");
    assert.deepEqual(JSON.parse(String(fa["nested"])), { token: "[REDACTED]", items: [1, 2] });
    assert.equal(b!.body.stringValue, "payment failed with Bearer [REDACTED]");
    assert.deepEqual(JSON.parse(String(attrs(b!.attributes)["error"])).code, "DECLINED");
    const raw = col.hits.map((h) => h.raw.toString("utf8")).join("");
    for (const secret of ["hunter2", "dbpass", "abcdefghijklmnop", "\"abc\"", "collector-secret"]) assert.ok(!raw.includes(secret), `${secret} never leaves the process`);
    const printedA = JSON.parse(printed.find((l) => l.includes("order accepted"))!);
    assert.equal(printedA.password, "[REDACTED]", "printed and exported agree");
    const res = col.json("/v1/logs")[0].resourceLogs[0].resource.attributes as Attr[];
    assert.equal(attrs(res)["service.name"], "logs-under-test");
    // after shutdown the exporter is gone: logging is back to printing only
    log("info", "after shutdown", {});
    assert.equal(records(col.json("/v1/logs")).length, 4);
  } finally { await otel.shutdown().catch(() => undefined); await col.close(); resetLogging(); }
});

test("logs over OTLP/HTTP protobuf (the specification default), and no /v1/logs at all when logs are off", { timeout: 30_000 }, async () => {
  const col = await collector();
  quiet();
  const on = await startOtel({ endpoint: new URL(`http://127.0.0.1:${col.port}`), headers: {}, intervalMs: 60_000, traces: false, logs: true, serviceName: "logs-proto", protocol: "http/protobuf" }, new Telemetry("logs-proto"));
  log("warn", "protobuf line", { orderId: 7 });
  await on.shutdown();
  const hit = col.hits.find((h) => h.path === "/v1/logs")!;
  assert.ok(hit, "posted to /v1/logs");
  assert.match(hit.contentType, /x-protobuf/);
  assert.ok(hit.raw.includes(Buffer.from("protobuf line")) && hit.raw.includes(Buffer.from("logs-proto")), "the protobuf payload carries the message and the resource");
  col.hits.length = 0;
  const off = await startOtel({ endpoint: new URL(`http://127.0.0.1:${col.port}`), headers: {}, intervalMs: 60_000, traces: false, logs: false, serviceName: "logs-off", protocol: "http/json" }, new Telemetry("logs-off"));
  log("warn", "not exported", {});
  await off.shutdown();
  assert.equal(col.hits.filter((h) => h.path === "/v1/logs").length, 0, "logs off: nothing is sent to /v1/logs");
  await col.close(); resetLogging();
});

test("backlog gauges: consumer lag, pending and dead-letter depth from the last sample; a value the broker did not give is no data point", { timeout: 30_000 }, async () => {
  const col = await collector();
  const t = new Telemetry("gw");
  t.externals.dispatch = () => ({ metrics: { published: 3 }, health: { status: "up" }, backlog: { provider: "redis", sampledAt: new Date().toISOString(), durationMs: 2, intervalMs: 15000,
    consumers: [{ channel: "orders.events", group: "billing", lag: 7, pending: 2 }, { channel: "users.events", group: "billing", lag: null, pending: null, error: "timeout" }],
    deadLetters: [{ channel: "orders.events", deadLetterChannel: "orders.events.dlq", depth: 3 }, { channel: "users.events", deadLetterChannel: "users.events.dlq", depth: null, error: "timeout" }] } });
  const otel = await startOtel({ endpoint: new URL(`http://127.0.0.1:${col.port}`), headers: {}, intervalMs: 60_000, traces: false, serviceName: "gw", protocol: "http/json" }, t);
  await otel.shutdown(); // flush + shutdown: each export is one complete collection
  const m = col.json("/v1/metrics").slice(0, 1);
  assert.deepEqual(gauges(m, "pso.dispatch.consumer_lag"), [{ value: 7, attrs: { "messaging.destination.name": "orders.events", "messaging.consumer.group.name": "billing" } }]);
  assert.deepEqual(gauges(m, "pso.dispatch.consumer_pending"), [{ value: 2, attrs: { "messaging.destination.name": "orders.events", "messaging.consumer.group.name": "billing" } }]);
  assert.deepEqual(gauges(m, "pso.dispatch.dead_letter_depth"), [{ value: 3, attrs: { "messaging.destination.name": "orders.events.dlq" } }]);
  // not measured: no gauge data at all (never zeros)
  const col2 = await collector();
  const t2 = new Telemetry("gw2");
  t2.externals.dispatch = () => ({ metrics: { published: 0 }, health: { status: "up" }, backlog: null });
  const o2 = await startOtel({ endpoint: new URL(`http://127.0.0.1:${col2.port}`), headers: {}, intervalMs: 60_000, traces: false, serviceName: "gw2", protocol: "http/json" }, t2);
  await o2.shutdown();
  for (const n of ["pso.dispatch.consumer_lag", "pso.dispatch.consumer_pending", "pso.dispatch.dead_letter_depth"]) assert.deepEqual(gauges(col2.json("/v1/metrics"), n), []);
  await col.close(); await col2.close();
});

test("Studio and dispatch:health read the backlog without inventing values", () => {
  assert.deepEqual(backlogOf({ metrics: {} }), { state: "not-measured", reason: "the service does not report consumer lag (a runtime older than this Studio)" });
  assert.equal(backlogOf({ backlog: null }).state, "not-measured");
  assert.equal(backlogOf({ backlog: { sampledAt: null } }).state, "pending");
  const s = backlogOf({ backlog: { provider: "kafka", sampledAt: "2026-12-20T00:00:00.000Z", consumers: [{ channel: "a", group: "g", lag: 4, pending: null }, { channel: "b", group: "g", lag: -1, pending: null, error: "timeout" }], deadLetters: [{ channel: "a", deadLetterChannel: "a.dlq", depth: 0 }] } });
  assert.deepEqual(s, { state: "sampled", sampledAt: "2026-12-20T00:00:00.000Z", provider: "kafka", consumers: [{ channel: "a", group: "g", lag: 4, pending: null, error: null }, { channel: "b", group: "g", lag: null, pending: null, error: "timeout" }], deadLetters: [{ channel: "a.dlq", depth: 0, error: null }] });
  const prom = backlogFromPrometheus(`# TYPE pso_dispatch_consumer_lag gauge\npso_dispatch_consumer_lag{channel="orders.events",group="billing"} 5\npso_dispatch_consumer_pending{channel="orders.events",group="billing"} 1\npso_dispatch_dead_letter_depth{channel="orders.events.dlq"} 2\n`);
  assert.deepEqual(prom, { consumers: [{ channel: "orders.events", group: "billing", lag: 5, pending: 1 }], deadLetters: [{ channel: "orders.events.dlq", depth: 2 }], sampledAt: null });
  assert.equal(backlogFromPrometheus("pso_dispatch_published_total 3\n"), null);
});

// ---- the real orchestrator with a real Redis broker
const REPO = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const dist = (pkg: string): string => JSON.stringify(join(REPO, "packages", pkg, "dist", "index.js"));
const REDIS = (sessionEnv(undefined, ["redis"]) as Record<string, string | undefined>)["PSO_TEST_REDIS_URL"] ?? "redis://127.0.0.1:1";
const reachable = await new Promise<boolean>((r) => { const u = new URL(REDIS); const c = connect(Number(u.port || 6379), u.hostname); c.once("connect", () => { c.destroy(); r(true); }); c.once("error", () => r(false)); });
const cleanup: Array<() => unknown> = [];
after(async () => { for (const f of cleanup.reverse()) await Promise.resolve(f()).catch(() => undefined); });

test("orchestrator + Redis: request, action and handler logs exported with their trace; lag and dead-letter depth in diagnostics, OTLP, Studio and dispatch:health", { timeout: 120_000, skip: reachable ? false : "no local Redis (node support/scripts/dispatch-brokers.mjs up): not run" }, async () => {
  const project = tmp("pso-otel-logs-"); cleanup.push(() => rmSync(project, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }));
  const appDir = join(project, "dist"), channel = `pso-backlog-${Date.now()}`;
  mkdirSync(join(appDir, "dispatch", "demo"), { recursive: true }); mkdirSync(join(appDir, "routes", "demo"), { recursive: true });
  writeFileSync(join(appDir, "dispatch", "demo", "EVENTS.pso.js"), `const d = require(${dist("dispatch")}); const http = require(${dist("http")});
class Seen { async handle(p) { if (p.poison) throw new TypeError("poison"); http.log("warn", "handler ran", { component: "demo.Seen", apiKey: "handler-secret" }); globalThis.__psoBacklogHandled = (globalThis.__psoBacklogHandled ?? 0) + 1; } }
d.DispatchConsumer("demo.thing.happened")(Seen);
exports.default = d.defineEvents({ events: [{ name: "demo.thing.happened", version: 1, channel: ${JSON.stringify(channel)} }], consumers: [Seen] });
`);
  writeFileSync(join(appDir, "routes", "demo", "ROUTES.pso.js"), `const http = require(${dist("http")}); const d = require(${dist("dispatch")});
class PubController { constructor(dispatch) { this.dispatch = dispatch; } async pub() { http.log("info", "publishing", { component: "demo.Pub" }); await this.dispatch.publish("demo.thing.happened", { poison: false }); return { ok: true }; }
  async poison() { await this.dispatch.publish("demo.thing.happened", { poison: true }); return { ok: true }; } }
Reflect.defineMetadata("design:paramtypes", [d.Dispatch], PubController);
http.Controller()(PubController); http.RestController("/pub")(PubController); http.Get("/")(PubController.prototype, "pub"); http.Public()(PubController.prototype, "pub"); http.Get("/poison")(PubController.prototype, "poison"); http.Public()(PubController.prototype, "poison");
exports.PubController = PubController;
exports.default = http.defineRoutes({ routes: [{ method: "GET", path: "/pub", controller: PubController, action: "pub", security: { public: true } }, { method: "GET", path: "/pub/poison", controller: PubController, action: "poison", security: { public: true } }] });
`);
  writeFileSync(join(appDir, "routes", "demo", "MODULE.pso.js"), `const core = require(${dist("core")}); const r = require("./ROUTES.pso.js");
exports.default = core.defineModule({ name: "demo", controllers: [r.PubController], providers: [], routes: r.default });
`);
  const pem = join(project, "public.pem");
  writeFileSync(pem, generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }) as string);
  const col = await collector(); cleanup.push(() => col.close());
  const token = "d".repeat(40);
  const vars: Record<string, string> = { PSO_JWT_ISSUER: "https://idp.test", PSO_JWT_AUDIENCE: "pso-api", PSO_JWT_PUBLIC_KEY_FILE: pem, PSO_JWT_ALGORITHMS: "ES256", RATE_LIMIT_PER_MINUTE: "0",
    PSO_DISPATCH_ENABLED: "true", PSO_DISPATCH_PROVIDER: "redis", PSO_DISPATCH_REDIS_URL: REDIS, PSO_DISPATCH_BACKLOG_INTERVAL: "1s", PSO_CFG_dispatch__retry__maxAttempts: "1",
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${col.port}`, OTEL_EXPORTER_OTLP_PROTOCOL: "http/json", OTEL_SERVICE_NAME: "gw-logs", PSO_OTEL_EXPORT_INTERVAL_MS: "500", PSO_OTEL_LOGS: "true",
    PSO_LOG_LEVEL: "info", PSO_LOG_FORMAT: "json", PSO_DIAGNOSTICS_TOKEN: token, PSO_SERVICE: "gw-logs" };
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(PSO_|RATE_LIMIT_|OTEL_)/.test(k)) delete process.env[k];
  Object.assign(process.env, vars);
  setLogSink(() => undefined);
  let app: App | undefined;
  try {
    const port = await unusedPort();
    app = await bootstrap({ appDir, projectDir: project, port, host: "127.0.0.1" });
    const trace = "6bf92f3577b34da6a3ce929d0e0e4736", caller = "20f067aa0ba902b7";
    const r = await fetch(`http://127.0.0.1:${port}/pub`, { headers: { traceparent: `00-${trace}-${caller}-01` } });
    assert.equal(r.status, 200, await r.text());
    const serverSpan = /^00-[0-9a-f]{32}-([0-9a-f]{16})-01$/.exec(r.headers.get("traceparent")!)![1]!;
    const g = globalThis as { __psoBacklogHandled?: number };
    const until = async (f: () => boolean | Promise<boolean>, what: string) => { const end = Date.now() + 30_000; while (!(await f())) { if (Date.now() > end) throw new Error(`timeout: ${what}`); await new Promise((res) => setTimeout(res, 100)); } };
    await until(() => (g.__psoBacklogHandled ?? 0) >= 1, "handled");
    assert.equal((await fetch(`http://127.0.0.1:${port}/pub/poison`)).status, 200);
    const diag = async () => (await (await fetch(`http://127.0.0.1:${port}/_pso/telemetry`, { headers: { authorization: `Bearer ${token}` } })).json()) as any;
    await until(async () => (await diag()).dispatch?.backlog?.deadLetters?.[0]?.depth === 1, "dead-letter depth 1 in diagnostics");
    const bl = (await diag()).dispatch.backlog;
    assert.deepEqual(bl.consumers, [{ channel, group: "gw-logs", lag: 0, pending: 0 }], "caught up, read from Redis");
    assert.equal(bl.provider, "redis"); assert.equal(bl.intervalMs, 1000);

    // Studio and dispatch:health read the same document
    const studio = await telemetryOf({ services: [{ name: "gw-logs", runtime: "node", port }] } as never, { PSO_DIAGNOSTICS_TOKEN: token });
    const sb = studio.services[0]!.metrics!.dispatch!.backlog;
    assert.equal(sb.state, "sampled");
    assert.deepEqual(sb.state === "sampled" ? [sb.consumers[0]!.lag, sb.deadLetters[0]!.depth, sb.deadLetters[0]!.channel] : [], [0, 1, `${channel}.dlq`]);
    const health = await dispatchHealthOf({ service: "gw-logs", runtime: "node", provider: "redis", enabled: true } as never, { name: "gw-logs", runtime: "node", port } as never, { PSO_DIAGNOSTICS_TOKEN: token });
    assert.deepEqual(health.backlog?.deadLetters, [{ channel: `${channel}.dlq`, depth: 1 }]);
    assert.match(formatDispatchHealth([health]), new RegExp(`dead-letter depth 1  ${channel.replace(/[.]/g, "\\.")}\\.dlq`));

    // the OTLP metrics carry the same gauges
    await until(() => gauges(col.json("/v1/metrics"), "pso.dispatch.dead_letter_depth").some((p) => p.value === 1), "dead-letter depth gauge exported");
    assert.ok(gauges(col.json("/v1/metrics"), "pso.dispatch.consumer_lag").some((p) => p.value === 0 && p.attrs["messaging.destination.name"] === channel && p.attrs["messaging.consumer.group.name"] === "gw-logs"));
    await app.close(); app = undefined; // flushes the exporters

    const recs = records(col.json("/v1/logs"));
    const request = recs.find((x) => x.body.stringValue === "request" && attrs(x.attributes)["path"] === "/pub")!;
    const action = recs.find((x) => x.body.stringValue === "publishing")!;
    const handler = recs.find((x) => x.body.stringValue === "handler ran")!;
    assert.ok(request && action && handler, `request, action and handler lines exported (got ${recs.map((x) => x.body.stringValue).join(", ")})`);
    assert.deepEqual([request.traceId, request.spanId], [trace, serverSpan], "the request line carries the server span");
    assert.deepEqual([action.traceId, action.spanId], [trace, serverSpan], "a line logged in the action carries the request's span");
    assert.equal(handler.traceId, trace, "a line logged in the dispatch handler continues the request's trace");
    assert.notEqual(handler.spanId, serverSpan, "... with the consumer span's id");
    assert.equal(attrs(handler.attributes)["apiKey"], "[REDACTED]");
    assert.ok(!col.hits.map((h) => h.raw.toString("utf8")).join("").includes("handler-secret"));
  } finally {
    await app?.close().catch(() => undefined);
    resetLogging();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});
