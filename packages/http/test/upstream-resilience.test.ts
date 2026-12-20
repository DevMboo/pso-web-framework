import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Upstream, UpstreamClient, UpstreamCallError, CircuitBreaker, loadUpstreamResilience, retryEligible, backoffDelay, parseRetryAfter, DEFAULT_RESILIENCE, Telemetry, loadUpstreams } from "../src/index.ts";
import { contexts, rawBodies } from "../src/context.ts";
import type { ResilienceSettings } from "../src/upstream-resilience.ts";

/**
 * Retries and the circuit breaker of the orchestrator's upstream calls, against REAL local HTTP servers (no mocked HTTP layer):
 * the upstream is a node:http server that counts what reaches it; `Upstream.forward` runs inside a real orchestrator-side server.
 */

type Handler = (req: IncomingMessage, res: ServerResponse, n: number) => void;
interface Stub { port: number; hits: Array<{ method: string; at: number; body: string }>; handler: Handler; server: Server }
const servers: Server[] = [];
after(async () => { for (const s of servers) { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); } });

async function upstream(handler: Handler): Promise<Stub> {
  const stub: Stub = { port: 0, hits: [], handler, server: undefined as unknown as Server };
  stub.server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => { stub.hits.push({ method: req.method ?? "", at: Date.now(), body: Buffer.concat(chunks).toString("utf8") }); stub.handler(req, res, stub.hits.length); });
  });
  await new Promise<void>((r) => stub.server.listen(0, "127.0.0.1", r));
  servers.push(stub.server);
  stub.port = (stub.server.address() as AddressInfo).port;
  return stub;
}
const answer = (res: ServerResponse, status: number, body: unknown = { ok: status < 400 }, headers: Record<string, string> = {}): void => {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...headers });
  res.end(data);
};
const settings = (over: { retry?: Partial<ResilienceSettings["retry"]>; breaker?: Partial<ResilienceSettings["breaker"]> } = {}): ResilienceSettings =>
  ({ retry: { ...DEFAULT_RESILIENCE.retry, ...over.retry }, breaker: { ...DEFAULT_RESILIENCE.breaker, ...over.breaker } });
function register(name: string, stub: Stub, s: ResilienceSettings): CircuitBreaker | undefined {
  const breaker = s.breaker.enabled ? new CircuitBreaker(name, s.breaker) : undefined;
  Upstream.services.set(name, { host: "127.0.0.1", port: stub.port, prefix: "", resilience: s, ...(breaker ? { breaker } : {}) });
  return breaker;
}
const client = new UpstreamClient();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const failure = async (p: Promise<unknown>): Promise<UpstreamCallError> => { try { await p; } catch (e) { assert.ok(e instanceof UpstreamCallError, String(e)); return e; } assert.fail("the call succeeded"); };

// ---------------------------------------------------------------- pure rules

test("retry eligibility: idempotent methods; POST/PATCH only with retryNonIdempotent AND an Idempotency-Key", () => {
  const r = DEFAULT_RESILIENCE.retry;
  for (const m of ["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]) assert.equal(retryEligible(m, {}, r), true, m);
  assert.equal(retryEligible("POST", {}, r), false);
  assert.equal(retryEligible("POST", { "idempotency-key": "k1" }, r), false, "the key alone is not enough");
  assert.equal(retryEligible("POST", { "Idempotency-Key": "k1" }, { ...r, retryNonIdempotent: true }), true);
  assert.equal(retryEligible("PATCH", {}, { ...r, retryNonIdempotent: true }), false, "the flag alone is not enough");
  assert.equal(retryEligible("GET", {}, { ...r, maxAttempts: 1 }), false);
});

test("backoff: full jitter within min(maxBackoff, backoff * 2^(n-1)); Retry-After as seconds or HTTP-date", () => {
  const r = { ...DEFAULT_RESILIENCE.retry, backoffMs: 100, maxBackoffMs: 350 };
  assert.equal(backoffDelay(1, r, () => 0.999999), 99);
  assert.equal(backoffDelay(2, r, () => 0.999999), 199);
  assert.equal(backoffDelay(3, r, () => 0.999999), 349, "capped by maxBackoffMs");
  assert.equal(backoffDelay(3, r, () => 0), 0);
  assert.equal(parseRetryAfter("2"), 2000);
  const now = Date.parse("2026-01-01T00:00:00Z");
  assert.equal(parseRetryAfter("Thu, 01 Jan 2026 00:00:03 GMT", now), 3000);
  assert.equal(parseRetryAfter("soon"), undefined);
  assert.equal(parseRetryAfter(undefined), undefined);
});

test("configuration: file and variables (the variable wins), defaults, invalid values named; resilience variables are not upstreams", () => {
  const dir = mkdtempSync(join(tmpdir(), "pso-res-"));
  try {
    writeFileSync(join(dir, "pso.config.json"), JSON.stringify({ http: { upstreams: { orders: { retry: { maxAttempts: 4, backoffMs: 50 }, circuitBreaker: { enabled: true, openMs: 1000 } } } } }));
    const problems: string[] = [];
    const s = loadUpstreamResilience("orders", { PSO_UPSTREAM_ORDERS_RETRY_MAX_ATTEMPTS: "3" }, dir, problems);
    assert.deepEqual(problems, []);
    assert.deepEqual(s, { retry: { maxAttempts: 3, backoffMs: 50, maxBackoffMs: 2000, retryNonIdempotent: false }, breaker: { enabled: true, failureThreshold: 5, openMs: 1000, halfOpenProbes: 1 } });
    assert.deepEqual(loadUpstreamResilience("other", {}, dir, problems), DEFAULT_RESILIENCE);
    const bad: string[] = [];
    loadUpstreamResilience("pay-ments", { PSO_UPSTREAM_PAY_MENTS_RETRY_MAX_ATTEMPTS: "9", PSO_UPSTREAM_PAY_MENTS_CIRCUIT_BREAKER: "yes", PSO_UPSTREAM_PAY_MENTS_CIRCUIT_OPEN_MS: "-1", PSO_UPSTREAM_PAY_MENTS_RETRY_BACKOFF_MS: "500", PSO_UPSTREAM_PAY_MENTS_RETRY_MAX_BACKOFF_MS: "100" }, undefined, bad);
    assert.equal(bad.length, 4, bad.join("\n"));
    assert.ok(bad.some((p) => p.includes("PSO_UPSTREAM_PAY_MENTS_RETRY_MAX_ATTEMPTS") && p.includes("between 1 and 5")));
    assert.ok(bad.some((p) => p.includes("PSO_UPSTREAM_PAY_MENTS_CIRCUIT_BREAKER") && p.includes("true or false")));
    assert.ok(bad.some((p) => p.includes("PSO_UPSTREAM_PAY_MENTS_CIRCUIT_OPEN_MS")));
    assert.ok(bad.some((p) => p.includes("maxBackoffMs")));
    const ups = loadUpstreams(undefined, { PSO_UPSTREAM_ORDERS: "127.0.0.1:9001", PSO_UPSTREAM_ORDERS_RETRY_MAX_ATTEMPTS: "3", PSO_UPSTREAM_ORDERS_CIRCUIT_BREAKER: "true", PSO_UPSTREAM_ORDERS_CIRCUIT_HALF_OPEN_PROBES: "2" });
    assert.deepEqual([...ups.keys()], ["orders"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- UpstreamClient

test("UpstreamClient: a GET answered 503 is retried up to maxAttempts; the last answer is the error", async () => {
  const s = await upstream((_req, res) => answer(res, 503));
  register("r-get", s, settings({ retry: { maxAttempts: 3, backoffMs: 5, maxBackoffMs: 20 } }));
  const e = await failure(client.get("r-get", "/x"));
  assert.equal(e.kind, "status"); assert.equal(e.status, 503); assert.equal(e.circuitOpen, false);
  assert.equal(s.hits.length, 3);
});

test("UpstreamClient: success on the second attempt; 500, 404 and TLS-like permanent failures are not retried", async () => {
  const s = await upstream((_req, res, n) => answer(res, n === 1 ? 502 : 200, { n }));
  register("r-then-ok", s, settings({ retry: { backoffMs: 5 } }));
  assert.deepEqual(await client.get("r-then-ok", "/x"), { n: 2 });
  assert.equal(s.hits.length, 2);
  for (const status of [500, 404, 429]) {
    const t = await upstream((_req, res) => answer(res, status));
    register(`r-${status}`, t, settings({ retry: { maxAttempts: 5, backoffMs: 5 } }));
    await failure(client.get(`r-${status}`, "/x"));
    assert.equal(t.hits.length, 1, `${status} is not retried`);
  }
});

test("UpstreamClient: POST is not retried without an Idempotency-Key, nor with the key alone; with the key and the flag it is", async () => {
  const s = await upstream((_req, res) => answer(res, 503));
  register("r-post", s, settings({ retry: { maxAttempts: 3, backoffMs: 5 } }));
  await failure(client.post("r-post", "/orders", { a: 1 }));
  assert.equal(s.hits.length, 1);
  await failure(client.post("r-post", "/orders", { a: 1 }, { headers: { "Idempotency-Key": "k-1" } }));
  assert.equal(s.hits.length, 2, "the key without retryNonIdempotent is not enough");
  register("r-post", s, settings({ retry: { maxAttempts: 3, backoffMs: 5, retryNonIdempotent: true } }));
  await failure(client.post("r-post", "/orders", { a: 1 }, { headers: { "Idempotency-Key": "k-1" } }));
  assert.equal(s.hits.length, 5);
  assert.deepEqual(s.hits.slice(2).map((h) => h.body), ['{"a":1}', '{"a":1}', '{"a":1}'], "the same body is sent again");
});

test("UpstreamClient: a connection failure is retried (nothing listens on the port)", async () => {
  const s = await upstream((_req, res) => answer(res, 200));
  const port = s.port;
  s.server.closeAllConnections(); await new Promise<void>((r) => s.server.close(() => r()));
  servers.splice(servers.indexOf(s.server), 1);
  const breaker = new CircuitBreaker("r-down", { enabled: true, failureThreshold: 10, openMs: 1000, halfOpenProbes: 1 });
  Upstream.services.set("r-down", { host: "127.0.0.1", port, prefix: "", resilience: settings({ retry: { maxAttempts: 3, backoffMs: 5 } }), breaker });
  const e = await failure(client.get("r-down", "/x", { timeoutMs: 5000 }));
  assert.ok(e.kind === "unavailable" || e.kind === "timeout", e.kind);
  assert.equal(breaker.snapshot().consecutiveFailures, 3, "every attempt was made and recorded");
});

test("UpstreamClient: Retry-After is honoured (it replaces the backoff, beyond maxBackoffMs)", async () => {
  const s = await upstream((_req, res, n) => (n === 1 ? answer(res, 503, {}, { "retry-after": "1" }) : answer(res, 200, { n })));
  register("r-after", s, settings({ retry: { backoffMs: 1, maxBackoffMs: 5 } }));
  assert.deepEqual(await client.get("r-after", "/x"), { n: 2 });
  const gap = s.hits[1]!.at - s.hits[0]!.at;
  assert.ok(gap >= 950, `waited ${gap} ms`);
});

test("UpstreamClient: backoff stays within its bounds", async () => {
  const s = await upstream((_req, res) => answer(res, 504));
  register("r-bounds", s, settings({ retry: { maxAttempts: 4, backoffMs: 40, maxBackoffMs: 60 } }));
  const t0 = Date.now();
  await failure(client.get("r-bounds", "/x"));
  assert.equal(s.hits.length, 4);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 40 + 60 + 60 + 400, `elapsed ${elapsed} ms exceeds the sum of the caps`);
});

test("UpstreamClient: the call's deadline stops retries (a Retry-After beyond it is not waited for)", async () => {
  const s = await upstream((_req, res) => answer(res, 503, {}, { "retry-after": "30" }));
  register("r-deadline", s, settings({ retry: { maxAttempts: 5, backoffMs: 5 } }));
  const t0 = Date.now();
  const e = await failure(client.get("r-deadline", "/x", { timeoutMs: 2000 }));
  assert.equal(e.status, 503);
  assert.equal(s.hits.length, 1);
  assert.ok(Date.now() - t0 < 1000);
});

test("UpstreamClient: the circuit opens after N consecutive failures, fails fast, half-opens after openMs, closes on success", async () => {
  let healthy = false;
  const s = await upstream((_req, res) => answer(res, healthy ? 200 : 500));
  const breaker = register("r-cb", s, settings({ retry: { maxAttempts: 1 }, breaker: { enabled: true, failureThreshold: 3, openMs: 300, halfOpenProbes: 1 } }))!;
  for (let i = 0; i < 3; i++) await failure(client.get("r-cb", "/x"));
  assert.equal(s.hits.length, 3);
  assert.equal(breaker.snapshot().state, "open");
  const fast = await failure(client.get("r-cb", "/x"));
  assert.equal(fast.kind, "unavailable"); assert.equal(fast.circuitOpen, true); assert.equal(fast.retryAfterSeconds, 1);
  assert.equal(s.hits.length, 3, "nothing was sent while the circuit is open");
  await sleep(350);
  healthy = true;
  assert.deepEqual(await client.get("r-cb", "/x"), { ok: true });
  assert.equal(s.hits.length, 4, "one probe");
  assert.equal(breaker.snapshot().state, "closed");
  assert.equal(breaker.snapshot().opens, 1);
});

test("UpstreamClient: a failed probe opens the circuit again; 4xx answers count as successes", async () => {
  let status = 503;
  const s = await upstream((_req, res) => answer(res, status));
  const breaker = register("r-cb2", s, settings({ retry: { maxAttempts: 1 }, breaker: { enabled: true, failureThreshold: 2, openMs: 200, halfOpenProbes: 1 } }))!;
  await failure(client.get("r-cb2", "/x")); await failure(client.get("r-cb2", "/x"));
  assert.equal(breaker.snapshot().state, "open");
  await sleep(250);
  await failure(client.get("r-cb2", "/x")); // the probe fails
  assert.equal(s.hits.length, 3);
  assert.equal(breaker.snapshot().state, "open"); assert.equal(breaker.snapshot().opens, 2);
  assert.equal((await failure(client.get("r-cb2", "/x"))).circuitOpen, true);
  assert.equal(s.hits.length, 3);
  await sleep(250);
  status = 404;
  await failure(client.get("r-cb2", "/x")); // a 404 is an answer: the upstream is healthy
  assert.equal(breaker.snapshot().state, "closed");
});

test("UpstreamClient: retries stop when the circuit opens during the call; the last real failure is the answer", async () => {
  const s = await upstream((_req, res) => answer(res, 503));
  const breaker = register("r-cb3", s, settings({ retry: { maxAttempts: 5, backoffMs: 5 }, breaker: { enabled: true, failureThreshold: 2, openMs: 10_000, halfOpenProbes: 1 } }))!;
  const e = await failure(client.get("r-cb3", "/x"));
  assert.equal(s.hits.length, 2);
  assert.equal(e.kind, "status"); assert.equal(e.status, 503); assert.equal(e.circuitOpen, false);
  assert.equal(breaker.snapshot().state, "open");
});

test("telemetry: retries are counted and the circuit state is part of the diagnostics document", async () => {
  const t = new Telemetry("gw");
  const previous = Upstream.telemetry;
  Upstream.telemetry = t;
  try {
    const s = await upstream((_req, res) => answer(res, 503));
    register("r-tel", s, settings({ retry: { maxAttempts: 2, backoffMs: 5 }, breaker: { enabled: true, failureThreshold: 2, openMs: 10_000, halfOpenProbes: 1 } }));
    t.externals.upstreamCircuits = () => Object.fromEntries([...Upstream.services].filter(([, x]) => x.breaker).map(([n, x]) => [n, x.breaker!.snapshot()]));
    await failure(client.get("r-tel", "/x"));
    await failure(client.get("r-tel", "/x"));
    const up = (t.snapshot()["upstream"] as Record<string, Record<string, unknown>>)["r-tel"]!;
    assert.equal(up["retries"], 1);
    assert.deepEqual(up["outcomes"], { bad_gateway: 1, circuit_open: 1 });
    assert.equal((up["circuit"] as { state: string }).state, "open");
  } finally { Upstream.telemetry = previous; }
});

// ---------------------------------------------------------------- Upstream.forward

/** An orchestrator-side server whose only route forwards to `service` (the request context is what the runtime would set). */
async function gateway(service: string, opts: { consumeBody?: boolean } = {}): Promise<number> {
  const server = createServer((req, res) => {
    const route = { method: req.method ?? "GET", path: "/p", service, public: true } as unknown as Parameters<typeof contexts.set>[1]["route"];
    contexts.set(req, { correlationId: "c-1", route, trace: { traceId: "a".repeat(32), spanId: "b".repeat(16), sampled: true } } as Parameters<typeof contexts.set>[1]);
    const go = (): void => { void new Upstream().forward(req, res, service as never); };
    if (opts.consumeBody) { const chunks: Buffer[] = []; req.on("data", (c: Buffer) => chunks.push(c)); req.on("end", () => { rawBodies.set(req, Buffer.concat(chunks)); go(); }); }
    else go();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return (server.address() as AddressInfo).port;
}
function call(port: number, method: string, body?: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: IncomingMessage["headers"]; body: string }> {
  return new Promise((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port, method, path: "/p", headers: { ...(body !== undefined ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) } : {}), ...headers } }, (res) => {
      const chunks: Buffer[] = []; res.on("data", (c: Buffer) => chunks.push(c));
      const done = (): void => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") });
      res.on("end", done); res.on("error", done); res.on("close", done);
    });
    r.on("error", reject);
    r.end(body);
  });
}

test("forward: a bodiless GET answered 503 is retried; the final upstream answer is passed through", async () => {
  const s = await upstream((_req, res, n) => answer(res, n < 3 ? 503 : 200, { n }));
  register("f-get", s, settings({ retry: { maxAttempts: 3, backoffMs: 5 } }));
  const r = await call(await gateway("f-get"), "GET");
  assert.equal(r.status, 200); assert.deepEqual(JSON.parse(r.body), { n: 3 });
  assert.equal(s.hits.length, 3);
});

test("forward: a streamed body is sent once (never retried); a body already read by @Body() is sent again", async () => {
  const s = await upstream((_req, res) => answer(res, 503));
  register("f-body", s, settings({ retry: { maxAttempts: 3, backoffMs: 5 } }));
  const streamed = await call(await gateway("f-body"), "PUT", '{"v":1}');
  assert.equal(streamed.status, 503);
  assert.equal(s.hits.length, 1, "a request body still streaming from the client cannot be repeated");
  const buffered = await call(await gateway("f-body", { consumeBody: true }), "PUT", '{"v":2}');
  assert.equal(buffered.status, 503);
  assert.equal(s.hits.length, 4);
  assert.deepEqual(s.hits.slice(1).map((h) => h.body), ['{"v":2}', '{"v":2}', '{"v":2}']);
});

test("forward: POST without an Idempotency-Key is not retried", async () => {
  const s = await upstream((_req, res) => answer(res, 502));
  register("f-post", s, settings({ retry: { maxAttempts: 3, backoffMs: 5, retryNonIdempotent: true } }));
  const r = await call(await gateway("f-post", { consumeBody: true }), "POST", "{}");
  assert.equal(r.status, 502);
  assert.equal(s.hits.length, 1);
});

test("forward: an open circuit answers the upstream_unavailable problem with Retry-After, without calling the upstream", async () => {
  const s = await upstream((_req, res) => answer(res, 500));
  register("f-cb", s, settings({ retry: { maxAttempts: 1 }, breaker: { enabled: true, failureThreshold: 2, openMs: 5000, halfOpenProbes: 1 } }));
  const port = await gateway("f-cb");
  assert.equal((await call(port, "GET")).status, 500);
  assert.equal((await call(port, "GET")).status, 500);
  const r = await call(port, "GET");
  assert.equal(r.status, 503);
  assert.match(String(r.headers["content-type"]), /application\/problem\+json/);
  assert.ok(Number(r.headers["retry-after"]) >= 1 && Number(r.headers["retry-after"]) <= 5, String(r.headers["retry-after"]));
  const p = JSON.parse(r.body) as Record<string, unknown>;
  assert.equal(p["code"], "PSO_UPSTREAM_UNAVAILABLE"); assert.equal(p["type"], "urn:pso:problem:upstream-unavailable"); assert.equal(p["correlationId"], "c-1");
  assert.equal(s.hits.length, 2);
});

test("forward: once the answer started streaming to the client nothing is retried", async () => {
  const s = await upstream((_req, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.write("partial"); setTimeout(() => res.destroy(), 20); });
  register("f-stream", s, settings({ retry: { maxAttempts: 3, backoffMs: 5 } }));
  const port = await gateway("f-stream");
  await call(port, "GET").catch(() => undefined);
  await sleep(100);
  assert.equal(s.hits.length, 1);
});
