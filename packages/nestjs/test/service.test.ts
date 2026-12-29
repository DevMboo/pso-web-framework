import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Controller, Get, Post, Body } from "@nestjs/common";
import { CurrentPrincipal as OrchestratorPrincipal, RequireScopes } from "@pso/security";
import { resetLogging, setLogSink } from "@pso/http";
import { TestIssuer } from "@pso/testing/security";
import { Public } from "../src/index.ts";
import { createTestService, type TestService } from "../src/testing.ts";
import { issue, newCa } from "../../cli/test/pki.ts";
import { decorate, ItemsModule, member, moduleOf } from "./fixture.ts";

const contracts = new URL("../../../support/fixtures/contracts/", import.meta.url);
const contract = <T>(rel: string): T => JSON.parse(readFileSync(new URL(rel, contracts), "utf8")) as T;
const issuer = new TestIssuer({ audience: "pso-api" });
const ID = "3f2b8c1e-5d4a-4f6b-9a7c-1e2d3c4b5a69";
let s: TestService;
const read = () => issuer.token({ sub: "u1", scopes: ["items:read"] });
const write = () => issuer.token({ sub: "u1", scopes: ["items:write"] });
const seen: IncomingMessage[] = [];
const stock = createServer((req, res) => {
  seen.push(req);
  const status = Number(/levels\/(\d{3})$/.exec(req.url ?? "")?.[1] ?? 200);
  res.writeHead(status, { "content-type": status === 200 ? "application/json" : "application/problem+json" });
  res.end(JSON.stringify(status === 200 ? { level: 7 } : { status, detail: "internal detail of stock" }));
});

before(async () => {
  await issuer.serve();
  await new Promise<void>((ok) => stock.listen(0, "127.0.0.1", ok));
  s = await createTestService({ modules: [ItemsModule], env: { ...issuer.env(), PSO_SERVICE_NAME: "items", PSO_SERVICE_PREFIX: "/shop", PSO_HTTP_MAX_BODY_BYTES: "200", PSO_UPSTREAM_STOCK: `127.0.0.1:${(stock.address() as AddressInfo).port}`, PSO_UPSTREAM_STOCK_PREFIX: "/stock" } });
});
after(async () => { await s?.close(); await issuer.close(); stock.closeAllConnections(); stock.close(); resetLogging(); });

async function problem(r: Response, status: number, code: string): Promise<Record<string, unknown>> {
  const p = await r.json() as Record<string, unknown>;
  assert.equal(r.status, status, JSON.stringify(p));
  assert.match(r.headers.get("content-type") ?? "", /^application\/problem\+json/);
  assert.equal(p["code"], code);
  assert.equal(p["status"], status);
  assert.equal(p["correlationId"], r.headers.get("x-correlation-id"));
  return p;
}

test("deny by default: 401 without a valid token, on every route and on paths that do not exist", async () => {
  for (const path of ["/shop/items", `/shop/items/${ID}`, "/shop/items/mine", "/shop/nothing", "/", "/items"]) {
    const r = await s.request("GET", path);
    assert.equal(r.headers.get("www-authenticate"), "Bearer");
    await problem(r, 401, "PSO_AUTH_UNAUTHORIZED");
  }
  for (const kind of ["expired", "wrong-audience", "unknown-key", "unsigned"] as const) await problem(await s.request("GET", "/shop/items", { token: issuer.invalidToken(kind) }), 401, "PSO_AUTH_UNAUTHORIZED");
  assert.deepEqual(await (await s.request("GET", "/shop/items/open")).json(), { open: true }, "@Public() is the only open door");
});

test("the shared JWT cases: the service reaches the verdict of every other runtime", async () => {
  const c = contract<{ issuer: string; audience: string; algorithms: string[]; jwks: unknown; cases: Array<{ name: string; token: string; authenticated: boolean }> }>("jwt/cases.json");
  const keys = createServer((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(c.jwks)); });
  await new Promise<void>((ok) => keys.listen(0, "127.0.0.1", ok));
  const one = await createTestService({ modules: [ItemsModule], env: { PSO_JWT_ISSUER: c.issuer, PSO_JWT_AUDIENCE: c.audience, PSO_JWT_ALGORITHMS: c.algorithms.join(","), PSO_JWT_JWKS_URI: `http://127.0.0.1:${(keys.address() as AddressInfo).port}/jwks.json` } });
  try { for (const k of c.cases) assert.equal((await one.request("GET", "/items/mine", { token: k.token })).status, k.authenticated ? 200 : 401, k.name); }
  finally { await one.close(); keys.closeAllConnections(); keys.close(); }
});

test("scopes and roles: 403 for a caller who lacks them, decided before the body is read", async () => {
  await problem(await s.request("GET", "/shop/items", { token: write() }), 403, "PSO_AUTH_FORBIDDEN");
  await problem(await s.request("GET", "/shop/items/admin", { token: read() }), 403, "PSO_AUTH_FORBIDDEN");
  assert.equal((await s.request("GET", "/shop/items/admin", { token: issuer.token({ sub: "a", scopes: ["items:read"], roles: ["root"] }) })).status, 200, "one of the roles is enough");
  await problem(await s.request("POST", "/shop/items", { token: read(), body: "{ not json" }), 403, "PSO_AUTH_FORBIDDEN");
  assert.deepEqual(await (await s.request("GET", "/shop/items/mine", { token: read() })).json(), { subject: "u1" });
});

test("400 lists every broken rule; unknown members, bad JSON, wrong types and repeated parameters are refused", async () => {
  const post = (body: unknown, headers?: Record<string, string>) => s.request("POST", "/shop/items", { token: write(), body, ...(headers ? { headers } : {}) });
  const p = await problem(await post({ sku: "A", price: "1.234", extra: 1 }), 400, "PSO_VALIDATION_FAILED");
  assert.deepEqual((p["errors"] as Array<{ field: string }>).map((e) => e.field).sort(), ["extra", "price", "sku"]);
  await problem(await post("{ not json"), 400, "PSO_HTTP_INVALID_JSON");
  await problem(await post(undefined), 400, "PSO_VALIDATION_FAILED");
  await problem(await post("sku=ABC", { "content-type": "application/x-www-form-urlencoded" }), 415, "PSO_HTTP_UNSUPPORTED_MEDIA_TYPE");
  for (const q of ["page=-1", "page=x", "page=1&page=2"]) await problem(await s.request("GET", `/shop/items?${q}`, { token: read() }), 400, "PSO_VALIDATION_FAILED");
  await problem(await s.request("GET", "/shop/items/not-a-uuid", { token: read() }), 400, "PSO_VALIDATION_FAILED");
  const ok = await post({ sku: "  ABC ", price: 49.9 });
  assert.equal(ok.status, 201);
  assert.equal(ok.headers.get("location"), "/shop/items/1", "completed with the service's prefix");
  assert.deepEqual(await ok.json(), { sku: "ABC", price: "49.9" });
});

test("the body limit applies to a declared length and to a stream", async () => {
  const big = { sku: "A".repeat(300), price: "1" };
  await problem(await s.request("POST", "/shop/items", { token: write(), body: big }), 413, "PSO_HTTP_PAYLOAD_TOO_LARGE");
  const stream = new ReadableStream({ start(c) { for (let i = 0; i < 5; i++) c.enqueue(new TextEncoder().encode("x".repeat(100))); c.close(); } });
  const r = await fetch(`${s.url}/shop/items`, { method: "POST", body: stream, duplex: "half", headers: { authorization: `Bearer ${write()}`, "content-type": "application/json" } } as RequestInit);
  await problem(r, 413, "PSO_HTTP_PAYLOAD_TOO_LARGE");
});

test("404, 405, 409 and 204; an unexpected error is a 500 that says nothing about its cause", async () => {
  const get = (path: string) => s.request("GET", path, { token: read() });
  const missing = await problem(await get("/shop/items/00000000-0000-4000-8000-000000000000"), 404, "PSO_HTTP_NOT_FOUND");
  assert.equal(missing["detail"], "item 00000000-0000-4000-8000-000000000000 does not exist");
  assert.equal(missing["instance"], "/shop/items/00000000-0000-4000-8000-000000000000");
  const nowhere = await problem(await get("/shop/<script>?x=1"), 404, "PSO_HTTP_NOT_FOUND");
  assert.doesNotMatch(String(nowhere["detail"]), /script/);
  await problem(await get("/shop/items/%zz"), 400, "PSO_HTTP_BAD_REQUEST");
  await problem(await get("/outside"), 404, "PSO_HTTP_NOT_FOUND");
  const r = await s.request("PATCH", "/shop/items", { token: read() });
  assert.match(r.headers.get("allow") ?? "", /GET/);
  await problem(r, 405, "PSO_HTTP_METHOD_NOT_ALLOWED");
  assert.equal((await problem(await get(`/shop/items/1${ID.slice(1)}`), 409, "PSO_HTTP_CONFLICT"))["detail"], "it changed");
  const lines: string[] = [];
  const noisy = await createTestService({ modules: [ItemsModule], env: { ...issuer.env(), PSO_LOG_LEVEL: "error", PSO_LOG_FORMAT: "json" } });
  setLogSink((l) => lines.push(l));
  try {
    const p = await problem(await noisy.request("GET", `/items/2${ID.slice(1)}`, { token: read() }), 500, "PSO_INTERNAL_ERROR");
    assert.doesNotMatch(JSON.stringify(p), /hunter2|bug/);
    assert.ok(lines.some((l) => l.includes(String(p["correlationId"]))), "the log line carries the correlation id of the answer");
    assert.doesNotMatch(lines.join("\n"), /hunter2/, "what looks like a credential is redacted");
  } finally { await noisy.close(); resetLogging(); }
  const gone = await s.request("DELETE", `/shop/items/${ID}`, { token: write() });
  assert.equal(gone.status, 204);
  assert.equal(await gone.text(), "");
});

test("the probes are outside the prefix and need no token; every answer has the PSO headers", async () => {
  const live = await s.request("GET", "/health/live");
  assert.deepEqual([live.status, await live.json()], [200, { status: "UP" }]);
  assert.deepEqual([(await s.request("GET", "/health/ready")).status, (await s.request("POST", "/health/ready")).status, (await s.request("GET", "/shop/health/ready")).status], [200, 405, 401]);
  const r = await s.request("GET", "/shop/items/open");
  assert.deepEqual(["x-content-type-options", "referrer-policy", "x-frame-options", "cache-control", "x-powered-by", "etag"].map((h) => r.headers.get(h)), ["nosniff", "no-referrer", "DENY", "no-store", null, null]);
  for (const c of contract<{ correlation: { cases: Array<{ name: string; incoming: string | null; propagated: boolean }> } }>("conformance/http.json").correlation.cases) {
    const got = (await s.request("GET", "/health/live", { headers: c.incoming === null ? {} : { "x-correlation-id": c.incoming } })).headers.get("x-correlation-id");
    if (c.propagated) assert.equal(got, c.incoming, c.name); else assert.match(got ?? "", /^[0-9a-f-]{36}$/, c.name);
  }
  const metrics = await (await s.request("GET", "/metrics")).text();
  assert.match(metrics, /pso_http_requests_total\{service="items",method="GET",route="\/shop\/items\/open",status="200"\} \d+/);
  assert.doesNotMatch(metrics, /script|00000000-0000/, "series are named by the declared path, never by the raw one");
});

test("malformed headers are answered with a problem", async () => {
  const port = Number(new URL(s.url).port);
  const answer = await new Promise<string>((ok) => { let t = ""; const c = connect(port, "127.0.0.1", () => c.write("GET / HTTP/1.1\r\nbad header\r\n\r\n")); c.on("data", (d) => { t += d.toString(); }); c.on("close", () => ok(t)); });
  assert.match(answer, /^HTTP\/1\.1 400 .*application\/problem\+json/s);
});

test("a call to another service carries the caller's token, the correlation id and the trace; its errors become this service's problems", async () => {
  const token = read();
  const trace = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const r = await s.request("GET", "/shop/items/remote/blue", { token, headers: { "x-correlation-id": "req-12345678", traceparent: trace } });
  assert.deepEqual([r.status, await r.json()], [200, { level: 7 }]);
  const got = seen.at(-1)!;
  assert.equal(got.url, "/stock/levels/blue");
  assert.equal(got.headers.authorization, `Bearer ${token}`);
  assert.equal(got.headers["x-correlation-id"], "req-12345678");
  assert.match(String(got.headers["traceparent"]), /^00-4bf92f3577b34da6a3ce929d0e0e4736-/);
  const get = (id: string) => s.request("GET", `/shop/items/remote/${id}`, { token });
  assert.doesNotMatch(JSON.stringify(await problem(await get("404"), 404, "PSO_UPSTREAM_NOT_FOUND")), /internal detail/);
  await problem(await get("401"), 502, "PSO_UPSTREAM_REJECTED");
  const before = seen.length;
  await problem(await get("503"), 502, "PSO_UPSTREAM_BAD_GATEWAY");
  assert.equal(seen.length - before, 2, "a GET answered 503 is tried once more (PSO_UPSTREAM_<NAME>_RETRY_MAX_ATTEMPTS)");
  assert.equal((await get("..%2F..%2Fadmin")).status, 200);
  assert.equal(seen.at(-1)!.url, "/stock/levels/..%2F..%2Fadmin", "a value stays one segment of the path: it cannot reach another one");
});

test("internal TLS: the service serves HTTPS, and with PSO_TLS_CLIENT_AUTH=require only a client with a certificate connects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pso-nest-tls-"));
  const ca = await newCa("internal"), server = await issue(ca, { cn: "items", dns: ["localhost"], ips: ["127.0.0.1"], usage: "server" }), client = await issue(ca, { cn: "gateway", usage: "client" }), stranger = await issue(await newCa("other"), { cn: "x", usage: "client" });
  const file = (name: string, text: string): string => { writeFileSync(join(dir, name), text); return join(dir, name); };
  const env = { ...issuer.env(), PSO_TLS_CERT_FILE: file("tls.crt", server.certPem), PSO_TLS_KEY_FILE: file("tls.key", server.keyPem) };
  const call = (url: string, o: object) => new Promise<number | string>((ok) => {
    httpsRequest(`${url}/items/open`, { ca: ca.pem, agent: false, ...o }, (r) => { r.resume(); ok(r.statusCode ?? 0); }).on("error", (e: NodeJS.ErrnoException) => ok(e.code ?? "error")).end();
  });
  const tls = await createTestService({ modules: [ItemsModule], env });
  const mutual = await createTestService({ modules: [ItemsModule], env: { ...env, PSO_TLS_CLIENT_CA_FILE: file("ca.crt", ca.pem), PSO_TLS_CLIENT_AUTH: "require" } });
  try {
    assert.match(tls.url, /^https:/);
    assert.equal(await call(tls.url, {}), 200);
    assert.equal(await call(mutual.url, { cert: client.certPem, key: client.keyPem }), 200);
    for (const o of [{}, { cert: stranger.certPem, key: stranger.keyPem }]) assert.equal(typeof await call(mutual.url, o), "string", "the connection is refused before HTTP");
  } finally { await tls.close(); await mutual.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("the rate limit is per client address and never touches the probes", async () => {
  const one = await createTestService({ modules: [ItemsModule], env: { ...issuer.env(), PSO_RATE_LIMIT_ENABLED: "true", PSO_RATE_LIMIT_LIMIT: "1", PSO_RATE_LIMIT_BURST: "2", PSO_RATE_LIMIT_TRUSTED_PROXIES: "127.0.0.0/8" } });
  try {
    const from = (ip: string) => one.request("GET", "/items/open", { headers: { "x-forwarded-for": ip } });
    assert.deepEqual([(await from("198.51.100.7")).status, (await from("198.51.100.7")).status], [200, 200]);
    const r = await from("198.51.100.7");
    assert.ok(Number(r.headers.get("retry-after")) >= 1);
    await problem(r, 429, "PSO_RATE_LIMITED");
    assert.equal((await from("198.51.100.8")).status, 200);
    assert.equal((await one.request("GET", "/health/live")).status, 200);
  } finally { await one.close(); }
});

test("CORS: only the listed origins, and a preflight needs no token", async () => {
  const one = await createTestService({ modules: [ItemsModule], env: { ...issuer.env(), PSO_CORS_ALLOWED_ORIGINS: "https://app.example.com" } });
  try {
    const pre = (origin: string) => one.request("OPTIONS", "/items", { headers: { origin, "access-control-request-method": "GET" } });
    assert.equal((await pre("https://app.example.com")).headers.get("access-control-allow-origin"), "https://app.example.com");
    assert.equal((await pre("https://evil.example.com")).headers.get("access-control-allow-origin"), null);
  } finally { await one.close(); }
});

test("start-up: a route that does not say who may call it stops the service", async () => {
  class Loose { a() { return 1; } b() { return 1; } c() { return 1; } d() { return 1; } }
  decorate(Loose, Controller("loose"));
  member(Loose, "a", [Get("a")]);
  member(Loose, "b", [Get("b"), Public(), RequireScopes("x:read")]);
  member(Loose, "c", [Post("c"), RequireScopes("x:write")], [Body()], [Object]);
  member(Loose, "d", [Get("d"), RequireScopes("x:read")], [OrchestratorPrincipal()]);
  await assert.rejects(createTestService({ modules: [moduleOf(Loose)], env: issuer.env() }), (e: Error) => {
    assert.match(e.message, /Loose\.a \(GET\) does not say who may call it/);
    assert.match(e.message, /Loose\.b \(GET\) is @Public\(\) and also requires a caller/);
    assert.match(e.message, /Loose\.c \(POST\) has a @Body\(\) whose type is not a class with @Dto\(\)/);
    assert.match(e.message, /Loose\.d \(GET\) uses a parameter decorator of the orchestrator/);
    return true;
  });
});

test("start-up: every bad setting is named at once, and no value is shown", async () => {
  const env = { PSO_SERVICE_NAME: "Bad Name", PORT: "x", PSO_ENV: "production", PSO_DB_SSLMODE: "maybe", PSO_DB_PASSWORD: "hunter2", PSO_TLS_CERT_FILE: "/nope.pem", PSO_RATE_LIMIT_TRUSTED_PROXIES: "10.0.0.0/99", PSO_CORS_ALLOWED_ORIGINS: "*", PSO_DISPATCH_ENABLED: "true" };
  await assert.rejects(createTestService({ modules: [ItemsModule], env }), (e: Error) => {
    for (const name of ["PSO_SERVICE_NAME", "PORT", "PSO_JWT_ISSUER", "PSO_DB_SSLMODE", "PSO_TLS_KEY_FILE", "PSO_RATE_LIMIT_TRUSTED_PROXIES", "PSO_CORS_ALLOWED_ORIGINS", "PSO Dispatch is not available"]) assert.ok(e.message.includes(name), name);
    assert.doesNotMatch(e.message, /hunter2/);
    return true;
  });
});

test("without PSO_JWT_* (development) nobody is a caller: 401, never open", async () => {
  const one = await createTestService({ modules: [ItemsModule] });
  try { await problem(await one.request("GET", "/items", { token: read() }), 401, "PSO_AUTH_UNAUTHORIZED"); assert.equal((await one.request("GET", "/items/open")).status, 200); } finally { await one.close(); }
});

test("a collector's address is answered with one warning: the runtime does not export over OTLP, and says so", async () => {
  const lines: string[] = [];
  setLogSink((l) => lines.push(l));
  try {
    await (await createTestService({ modules: [ItemsModule], env: { PSO_LOG_LEVEL: "warn", OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" } })).close();
    assert.equal(lines.filter((l) => /not available in the experimental NestJS runtime/.test(l)).length, 1, lines.join("\n"));
    lines.length = 0;
    await (await createTestService({ modules: [ItemsModule], env: { PSO_LOG_LEVEL: "warn" } })).close();
    assert.equal(lines.filter((l) => /OTLP/.test(l)).length, 0);
  } finally { resetLogging(); }
});
