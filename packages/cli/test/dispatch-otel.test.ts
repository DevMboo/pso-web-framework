import { test, after } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { createServer, type Server } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrap, startOtel, Telemetry, type App } from "@pso/http";
// @ts-expect-error plain ESM script shared with the Java tests
import { sessionEnv } from "../../../support/scripts/dispatch-brokers.mjs";
import { tmp, unusedPort } from "./helpers.ts";
import { DispatchRuntime, DEFAULT_SETTINGS, EventRegistry, parseEnvelope } from "@pso/dispatch";
import { MemoryAdapter } from "@pso/dispatch/testing";

// Dispatch spans of the Node runtime exported through the orchestrator's OpenTelemetry bridge (the OFFICIAL SDK and OTLP/HTTP JSON exporter)
// to a real OTLP endpoint: the same wiring runtime.ts installs when OTEL_EXPORTER_OTLP_ENDPOINT is set and traces are on.

async function collector(): Promise<{ port: number; bodies: string[]; close(): Promise<void> }> {
  const bodies: string[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => { if (req.url === "/v1/traces") bodies.push(Buffer.concat(chunks).toString("utf8")); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as { port: number }).port, bodies, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

type Attr = { key: string; value: { stringValue?: string; intValue?: string | number } };
type Span = { traceId: string; spanId: string; parentSpanId?: string; name: string; kind: number; status?: { code?: number }; attributes: Attr[] };

test("dispatch producer and consumer spans are exported by the OpenTelemetry SDK and form one trace with the publisher's caller", { timeout: 60_000 }, async () => {
  const col = await collector();
  const otel = await startOtel({ endpoint: new URL(`http://127.0.0.1:${col.port}`), headers: {}, intervalMs: 60_000, traces: true, serviceName: "dispatch-under-test", protocol: "http/json" }, new Telemetry("dispatch-under-test"));
  try {
    assert.equal(typeof otel.dispatchSpan, "function", "traces on: a dispatch span bridge exists");
    const registry = new EventRegistry();
    registry.add({ name: "users.created", version: 1, channel: "users.events" });
    const adapter = new MemoryAdapter();
    const request = { traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" }; // the HTTP request being handled
    const rt = new DispatchRuntime({ settings: { source: "users-service", ...DEFAULT_SETTINGS, retry: { enabled: true, maxAttempts: 2, initialDelayMs: 1, maxDelayMs: 1, multiplier: 1 } }, adapter, registry, sleep: async () => undefined,
      tracer: { current: () => request, export: (s) => otel.dispatchSpan!(s) } });
    let calls = 0;
    rt.registerFunction("users.created", () => { calls++; if (calls === 1) throw new RangeError("first attempt fails"); }, { group: "billing" });
    await rt.start();
    await rt.publish("users.created", { email: "someone@example.com" });
    const end = Date.now() + 5000;
    while (rt.metrics().consumed < 1 && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    await rt.stop();
    await otel.shutdown(); // flushes the batch processor

    const spans = col.bodies.flatMap((b) => (JSON.parse(b) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Span[] }> }> }).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
    const attrs = (s: Span) => Object.fromEntries(s.attributes.map((a) => [a.key, a.value.stringValue ?? Number(a.value.intValue)]));
    const producer = spans.find((s) => s.name === "users.events publish")!;
    const consumers = spans.filter((s) => s.name === "users.events process");
    assert.ok(producer, `producer span exported (got ${spans.map((s) => s.name).join(", ")})`);
    assert.equal(producer.kind, 4, "SPAN_KIND_PRODUCER");
    assert.equal(producer.traceId, "0af7651916cd43dd8448eb211c80319c");
    assert.equal(producer.parentSpanId, "b7ad6b7169203331", "child of the request span");
    assert.deepEqual(attrs(producer), { "messaging.system": "pso-dispatch", "messaging.operation.type": "publish", "messaging.destination.name": "users.events", "pso.event.type": "users.created" });
    assert.equal(parseEnvelope(adapter.log.get("users.events")![0]!.body).trace!.traceparent, `00-${producer.traceId}-${producer.spanId}-01`, "the envelope names exactly the exported producer span");
    assert.equal(consumers.length, 2, "one span per attempt");
    for (const c of consumers) { assert.equal(c.kind, 5, "SPAN_KIND_CONSUMER"); assert.deepEqual([c.traceId, c.parentSpanId], [producer.traceId, producer.spanId]); }
    const [failed, ok] = [consumers.find((c) => attrs(c)["pso.dispatch.attempt"] === 1)!, consumers.find((c) => attrs(c)["pso.dispatch.attempt"] === 2)!];
    assert.equal(failed.status?.code, 2, "STATUS_CODE_ERROR");
    assert.deepEqual([attrs(failed)["error.type"], attrs(failed)["pso.dispatch.outcome"], attrs(ok)["pso.dispatch.outcome"]], ["RangeError", "retry", "ack"]);
    assert.equal(attrs(ok)["messaging.consumer.group.name"], "billing");
    const raw = col.bodies.join("");
    assert.ok(!raw.includes("someone@example.com") && !raw.includes("first attempt fails"), "payloads and exception messages never leave in span data");
  } finally { await otel.shutdown().catch(() => undefined); await col.close(); }
});

test("traces off: the bridge offers no dispatch span sink, so the runtime gets no tracer", async () => {
  const col = await collector();
  const otel = await startOtel({ endpoint: new URL(`http://127.0.0.1:${col.port}`), headers: {}, intervalMs: 60_000, traces: false, serviceName: "x", protocol: "http/json" }, new Telemetry("x"));
  try { assert.equal(otel.dispatchSpan, undefined); } finally { await otel.shutdown(); await col.close(); }
});

// ---- the real orchestrator (bootstrap in this process) with a real Redis broker: a request publishes, a consumer handles, the collector
// receives one trace: caller -> server span -> producer span -> consumer span
const REPO = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const dist = (pkg: string): string => JSON.stringify(join(REPO, "packages", pkg, "dist", "index.js"));
const REDIS = (sessionEnv(undefined, ["redis"]) as Record<string, string | undefined>)["PSO_TEST_REDIS_URL"] ?? "redis://127.0.0.1:1";
const reachable = await new Promise<boolean>((r) => { const u = new URL(REDIS); const c = connect(Number(u.port || 6379), u.hostname); c.once("connect", () => { c.destroy(); r(true); }); c.once("error", () => r(false)); });
const cleanup: Array<() => unknown> = [];
after(async () => { for (const f of cleanup.reverse()) await Promise.resolve(f()).catch(() => undefined); });

test("orchestrator: a publication inside a request continues the request trace, and the consumer continues the producer span", { timeout: 120_000, skip: reachable ? false : "no local Redis (node support/scripts/dispatch-brokers.mjs up): not run" }, async () => {
  const project = tmp("pso-dispatch-otel-"); cleanup.push(() => rmSync(project, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }));
  const appDir = join(project, "dist"), channel = `pso-otel-${Date.now()}`;
  mkdirSync(join(appDir, "dispatch", "demo"), { recursive: true }); mkdirSync(join(appDir, "routes", "demo"), { recursive: true });
  writeFileSync(join(appDir, "dispatch", "demo", "EVENTS.pso.js"), `const d = require(${dist("dispatch")});
class Seen { async handle() { globalThis.__psoOtelHandled = (globalThis.__psoOtelHandled ?? 0) + 1; } }
d.DispatchConsumer("demo.thing.happened")(Seen);
exports.default = d.defineEvents({ events: [{ name: "demo.thing.happened", version: 1, channel: ${JSON.stringify(channel)} }], consumers: [Seen] });
`);
  writeFileSync(join(appDir, "routes", "demo", "ROUTES.pso.js"), `const http = require(${dist("http")}); const d = require(${dist("dispatch")});
class PubController { constructor(dispatch) { this.dispatch = dispatch; } async pub() { await this.dispatch.publish("demo.thing.happened", { secret: "payload-value" }); return { ok: true }; } }
Reflect.defineMetadata("design:paramtypes", [d.Dispatch], PubController);
http.Controller()(PubController); http.RestController("/pub")(PubController); http.Get("/")(PubController.prototype, "pub"); http.Public()(PubController.prototype, "pub");
exports.PubController = PubController;
exports.default = http.defineRoutes({ routes: [{ method: "GET", path: "/pub", controller: PubController, action: "pub", security: { public: true } }] });
`);
  writeFileSync(join(appDir, "routes", "demo", "MODULE.pso.js"), `const core = require(${dist("core")}); const r = require("./ROUTES.pso.js");
exports.default = core.defineModule({ name: "demo", controllers: [r.PubController], providers: [], routes: r.default });
`);
  const pem = join(project, "public.pem");
  writeFileSync(pem, generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }) as string);
  const col = await collector(); cleanup.push(() => col.close());
  const vars: Record<string, string> = { PSO_JWT_ISSUER: "https://idp.test", PSO_JWT_AUDIENCE: "pso-api", PSO_JWT_PUBLIC_KEY_FILE: pem, PSO_JWT_ALGORITHMS: "ES256", RATE_LIMIT_PER_MINUTE: "0",
    PSO_DISPATCH_ENABLED: "true", PSO_DISPATCH_PROVIDER: "redis", PSO_DISPATCH_REDIS_URL: REDIS, OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${col.port}`, OTEL_EXPORTER_OTLP_PROTOCOL: "http/json", OTEL_SERVICE_NAME: "gw-dispatch-otel", PSO_OTEL_EXPORT_INTERVAL_MS: "500", PSO_LOG_LEVEL: "error" };
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(PSO_|RATE_LIMIT_|OTEL_)/.test(k)) delete process.env[k];
  Object.assign(process.env, vars);
  let app: App | undefined;
  try {
    const port = await unusedPort();
    app = await bootstrap({ appDir, projectDir: project, port, host: "127.0.0.1" });
    const trace = "5bf92f3577b34da6a3ce929d0e0e4736", caller = "10f067aa0ba902b7";
    const r = await fetch(`http://127.0.0.1:${port}/pub`, { headers: { traceparent: `00-${trace}-${caller}-01` } });
    assert.equal(r.status, 200, await r.text());
    const g = globalThis as { __psoOtelHandled?: number };
    const end = Date.now() + 30_000;
    while ((g.__psoOtelHandled ?? 0) < 1 && Date.now() < end) await new Promise((res) => setTimeout(res, 50));
    assert.equal(g.__psoOtelHandled, 1, "the consumer handled the event");
    await app.close(); app = undefined; // flushes the exporter
    const spans = col.bodies.flatMap((b) => (JSON.parse(b) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Span[] }> }> }).resourceSpans.flatMap((x) => x.scopeSpans.flatMap((sc) => sc.spans))).filter((sp) => sp.traceId === trace);
    const server = spans.find((sp) => sp.name === "GET /pub"), producer = spans.find((sp) => sp.name === `${channel} publish`), consumer = spans.find((sp) => sp.name === `${channel} process`);
    assert.ok(server && producer && consumer, `one trace with server, producer and consumer spans (got ${spans.map((sp) => sp.name).join(", ")})`);
    assert.equal(server.parentSpanId, caller);
    assert.equal(producer.parentSpanId, server.spanId, "the producer span is a child of the request span");
    assert.equal(consumer.parentSpanId, producer.spanId, "the consumer continues the producer span carried in the envelope");
    assert.ok(!col.bodies.join("").includes("payload-value"), "payloads never leave in span data");
  } finally {
    await app?.close().catch(() => undefined);
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});
