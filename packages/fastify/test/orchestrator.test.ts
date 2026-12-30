import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { request as httpsRequest } from "node:https";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { resetLogging, setLogSink, UpstreamClient } from "@pso/http";
import { createTestOrchestrator, type TestOrchestrator, type TestResponse } from "@pso/fastify/testing";
import { TestIssuer } from "@pso/testing/security";
import { issue, newCa } from "../../cli/test/pki.ts";
import { appOf, ITEMS, oneModule, type AppFixture } from "./fixture.ts";

// a PSO orchestrator served by Fastify: the same answers as the PSO orchestrator (@pso/http)
const issuer = new TestIssuer({ audience: "pso-api" });
const ID = "3f2b8c1e-5d4a-4f6b-9a7c-1e2d3c4b5a69";
const read = () => issuer.token({ sub: "u1", scopes: ["items:read"] }), write = () => issuer.token({ sub: "u1", scopes: ["items:write"] });
const seen: IncomingMessage[] = [];
const stock = createServer((req, res) => {
  seen.push(req);
  const status = Number(/levels\/(\d{3})$/.exec(req.url ?? "")?.[1] ?? 200);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(status === 200 ? { level: 7 } : { detail: "internal detail of stock" }));
});
let app: AppFixture, workspaceFile: string, s: TestOrchestrator;
const start = (env: Record<string, string> = {}, fixture = app) => createTestOrchestrator({ appDir: fixture.appDir, workspaceFile, env: { ...issuer.env(), ...env } });

before(async () => {
  await issuer.serve();
  await new Promise<void>((ok) => stock.listen(0, "127.0.0.1", ok));
  app = appOf(ITEMS);
  workspaceFile = join(app.projectDir, "pso.workspace.json");
  const service = (name: string, port: number) => ({ name, path: name, runtime: "spring-boot", role: "service", port, prefix: `/${name}` });
  writeFileSync(workspaceFile, JSON.stringify({ schemaVersion: 1, name: "shop", services: [service("stock", (stock.address() as AddressInfo).port), service("billing", 8099)] }));
  s = await start({ MAX_BODY_BYTES: "200" });
});
after(async () => { await s?.close(); await issuer.close(); stock.closeAllConnections(); stock.close(); resetLogging(); app?.remove(); });

async function problem(r: TestResponse, status: number, code: string): Promise<Record<string, unknown>> {
  const text = await r.text();
  assert.equal(r.status, status, text);
  const p = JSON.parse(text) as Record<string, unknown>;
  assert.match(r.headers.get("content-type") ?? "", /^application\/problem\+json/);
  assert.deepEqual([p["code"], p["status"], p["correlationId"]], [code, status, r.headers.get("x-correlation-id")]);
  return p;
}
const get = (path: string, token = read()) => s.request("GET", path, { token });

test("only what ROUTES.pso.ts declares exists", async () => {
  await problem(await get("/items/hidden"), 400, "PSO_VALIDATION_FAILED"); // the undeclared handler is not reached: /items/:id is, and "hidden" is not an id
  for (const [m, p] of [["GET", "/nowhere"], ["GET", "/items/"], ["GET", "/items/a%2Fb"], ["PUT", "/items"], ["OPTIONS", "/items"], ["GET", "/items/%zz"], ["GET", "/health/other"], ["GET", "/items/versioned/x"]] as const) await problem(await s.request(m, p, { token: read() }), 404, "PSO_HTTP_NOT_FOUND");
  await problem(await get(`/items/${"a".repeat(500)}`), 400, "PSO_VALIDATION_FAILED"); // longer than a parameter Fastify accepts by default: it still reaches its route
  assert.equal((await s.request("HEAD", "/items/open")).status, 404);
  assert.equal(s.orchestrator.routes.length, 16);
});

test("401 without a valid token, 403 without the scope, decided before the body is read", async () => {
  const r = await s.request("GET", "/items");
  assert.equal(r.headers.get("www-authenticate"), "Bearer");
  await problem(r, 401, "PSO_AUTH_UNAUTHORIZED");
  for (const kind of ["expired", "wrong-audience", "unknown-key", "unsigned"] as const) await problem(await get("/items", issuer.invalidToken(kind)), 401, "PSO_AUTH_UNAUTHORIZED");
  await problem(await get("/items", write()), 403, "PSO_AUTH_FORBIDDEN");
  await problem(await s.request("POST", "/items", { token: read(), body: "{ not json" }), 403, "PSO_AUTH_FORBIDDEN");
  assert.deepEqual(await (await get("/items/mine")).json(), { subject: "u1" });
});

test("a fixed segment wins over a parameter; versions, 200, 201, 204 and an empty result", async () => {
  assert.deepEqual(await (await s.request("GET", "/items/open")).json(), { open: true, ready: true });
  assert.deepEqual(await (await get(`/items/${ID}`)).json(), { id: ID });
  assert.deepEqual(await (await s.request("GET", "/v2/items/versioned")).json(), { v: 2 });
  await problem(await get("/items/versioned"), 400, "PSO_VALIDATION_FAILED");
  assert.deepEqual(await (await get("/items?page=3")).json(), { page: 3 });
  assert.deepEqual(await (await get("/items")).json(), { page: 0 });
  const nothing = await s.request("GET", "/items/nothing");
  assert.deepEqual([nothing.status, await nothing.text(), nothing.headers.get("x-stamp")], [200, "null", "1"]);
  const post = await s.request("POST", "/items", { token: write(), body: { sku: "ABC", stock: 1 } });
  assert.deepEqual([post.status, await post.json()], [201, { sku: "ABC", stock: 1 }]);
  const made = await s.request("POST", "/items/made", { token: write(), body: { sku: "ABC" } });
  assert.deepEqual([made.status, made.headers.get("location")], [201, "/items/1"]);
  const gone = await s.request("DELETE", `/items/${ID}`, { token: write() });
  assert.deepEqual([gone.status, await gone.text()], [204, ""]);
});

test("400 lists every broken rule; bad JSON, other media types, repeated parameters and large bodies are refused", async () => {
  const post = (body: unknown, headers: Record<string, string> = {}) => s.request("POST", "/items", { token: write(), body, headers });
  const p = await problem(await post({ sku: "A", stock: "x", extra: 1 }), 400, "PSO_VALIDATION_FAILED");
  assert.deepEqual((p["errors"] as Array<{ field: string }>).map((e) => e.field).sort(), ["extra", "sku", "stock"]);
  await problem(await post("{ not json"), 400, "PSO_HTTP_INVALID_JSON");
  await problem(await post(undefined), 400, "PSO_VALIDATION_FAILED");
  await problem(await post("sku=ABC", { "content-type": "application/x-www-form-urlencoded" }), 415, "PSO_HTTP_UNSUPPORTED_MEDIA_TYPE");
  for (const q of ["page=-1", "page=x", "page=1&page=2"]) await problem(await get(`/items?${q}`), 400, "PSO_VALIDATION_FAILED");
  await problem(await post({ sku: "A".repeat(300) }), 413, "PSO_HTTP_PAYLOAD_TOO_LARGE");
  const stream = new ReadableStream({ start(c) { for (let i = 0; i < 5; i++) c.enqueue(new TextEncoder().encode("x".repeat(100))); c.close(); } });
  const r = await fetch(`${s.url}/items`, { method: "POST", body: stream, duplex: "half", headers: { authorization: `Bearer ${write()}`, "content-type": "application/json" } } as RequestInit);
  assert.equal(r.status, 413, "a stream that passes the limit is refused too");
});

// the security runtime is one per process (@pso/security): the tests that use a token on `s` come before those that start another one
test("a call to a service: the caller's token, the correlation id and the trace travel; its errors become problems; an undeclared service is refused", async () => {
  const token = read(), trace = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const r = await s.request("GET", "/items/remote/blue", { token, headers: { "x-correlation-id": "req-12345678", traceparent: trace } });
  assert.deepEqual([r.status, await r.json()], [200, { level: 7 }]);
  const got = seen.at(-1)!;
  assert.deepEqual([got.url, got.headers.authorization, got.headers["x-correlation-id"]], ["/stock/levels/blue", `Bearer ${token}`, "req-12345678"]);
  assert.match(String(got.headers["traceparent"]), /^00-4bf92f3577b34da6a3ce929d0e0e4736-/);
  assert.doesNotMatch(await (await get("/items/remote/404")).text(), /internal detail/);
  const before = seen.length;
  await problem(await get("/items/remote/503"), 502, "PSO_UPSTREAM_BAD_GATEWAY");
  assert.ok(seen.length > before);
  const count = seen.length;
  await problem(await s.request("GET", "/items/undeclared"), 500, "PSO_UPSTREAM_POLICY");
  assert.equal(seen.length, count, "nothing was sent");
});

test("relay answers with the status and body of the service; its 400, 404 and 409 stay, any other failure is a gateway problem", async () => {
  const ok = await get("/items/relayed/blue?q=a+b");
  assert.deepEqual([ok.status, await ok.json(), seen.at(-1)!.url], [200, { level: 7 }, "/stock/levels/blue?q=a+b"]);
  for (const [status, code] of [[400, "PSO_HTTP_BAD_REQUEST"], [404, "PSO_HTTP_NOT_FOUND"], [409, "PSO_HTTP_CONFLICT"]] as const) await problem(await get(`/items/relayed/${status}`), status, code);
  await problem(await get("/items/relayed/500"), 502, "PSO_UPSTREAM_BAD_GATEWAY");
  const count = seen.length;
  await problem(await get("/items/relayed/blue?q=1&q=2"), 400, "PSO_VALIDATION_FAILED");
  assert.equal(seen.length, count, "nothing was sent");
});

test("errors of the application become problems; an unexpected one says nothing about its cause", async () => {
  assert.equal((await problem(await get(`/items/0${ID.slice(1)}`), 404, "PSO_HTTP_NOT_FOUND"))["detail"], `item 0${ID.slice(1)} does not exist`);
  assert.equal((await problem(await get(`/items/1${ID.slice(1)}`), 409, "PSO_HTTP_CONFLICT"))["detail"], "it changed");
  const one = await start({ PSO_LOG_LEVEL: "error", PSO_LOG_FORMAT: "json" }), lines: string[] = [];
  setLogSink((l) => lines.push(l));
  try {
    const p = await problem(await one.request("GET", `/items/2${ID.slice(1)}`, { token: read() }), 500, "PSO_INTERNAL_ERROR");
    assert.doesNotMatch(JSON.stringify(p), /hunter2|bug/);
    assert.ok(lines.some((l) => l.includes(String(p["correlationId"]))), "the log line carries the correlation id of the answer");
    assert.doesNotMatch(lines.join("\n"), /hunter2/);
  } finally { await one.close(); resetLogging(); }
});

test("the middleware, filters and interceptors a route names", async () => {
  const r = await s.request("GET", "/items/nothing", { headers: { "x-stop": "1" } });
  assert.deepEqual([r.status, await r.text()], [202, "stopped"]);
  assert.equal((await s.request("GET", "/items/teapot")).status, 418);
  assert.deepEqual(await (await s.request("GET", "/items/wrapped")).json(), { wrapped: 1 });
});

test("probes, headers of every answer, telemetry only with its token", async () => {
  assert.deepEqual(await (await s.request("GET", "/health/live")).json(), { status: "UP" });
  assert.deepEqual(await (await s.request("GET", "/health/ready")).json(), { status: "UP", upstreams: 2 });
  const r = await s.request("GET", "/items/open", { headers: { "x-correlation-id": "req-12345678" } });
  assert.deepEqual(["x-content-type-options", "cache-control", "content-security-policy", "x-correlation-id", "x-powered-by", "etag"].map((h) => r.headers.get(h)), ["nosniff", "no-store", "default-src 'none'; frame-ancestors 'none'", "req-12345678", null, null]);
  assert.match(r.headers.get("traceparent") ?? "", /^00-[0-9a-f]{32}-[0-9a-f]{16}-/);
  assert.notEqual((await s.request("GET", "/items/open", { headers: { "x-correlation-id": "bad id" } })).headers.get("x-correlation-id"), "bad id");
  await problem(await s.request("GET", "/_pso/telemetry"), 404, "PSO_HTTP_NOT_FOUND");
  const token = "t".repeat(40), one = await start({ PSO_DIAGNOSTICS_TOKEN: token });
  try {
    await problem(await one.request("GET", "/_pso/telemetry"), 401, "PSO_AUTH_UNAUTHORIZED");
    const t = await one.request("GET", "/_pso/telemetry", { token });
    assert.equal(t.status, 200);
    assert.match(await t.text(), /shop-api/);
  } finally { await one.close(); }
});

test("a test replaces a provider by its class", async () => {
  const one = await createTestOrchestrator({ appDir: app.appDir, workspaceFile, env: issuer.env(), replace: [[UpstreamClient, { get: async () => ({ level: 99 }) }]] });
  try { assert.deepEqual(await (await one.request("GET", "/items/remote/x", { token: read() })).json(), { level: 99 }); } finally { await one.close(); }
});

test("the rate limit is per address, answers 429 and never touches the probes", async () => {
  const one = await start({ RATE_LIMIT_PER_MINUTE: "1", RATE_LIMIT_BURST: "2", RATE_LIMIT_TRUSTED_PROXIES: "127.0.0.0/8" });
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

test("a request beyond the concurrent limit is 503; malformed headers are answered with a problem", async () => {
  const one = await start({ MAX_CONCURRENT_REQUESTS: "1" });
  try {
    const slow = one.request("GET", "/items/slow");
    await new Promise((r) => setTimeout(r, 120));
    const r = await one.request("GET", "/items/open");
    assert.equal(r.headers.get("retry-after"), "1");
    assert.equal(r.status, 503);
    assert.equal((await slow).status, 200);
  } finally { await one.close(); }
  const answer = await new Promise<string>((ok) => { let t = ""; const c = connect(Number(new URL(s.url).port), "127.0.0.1", () => c.write("GET / HTTP/1.1\r\nbad header\r\n\r\n")); c.on("data", (d) => { t += d.toString(); }); c.on("close", () => ok(t)); });
  assert.match(answer, /^HTTP\/1\.1 400 .*application\/problem\+json/s);
});

test("shutdown lets the running request finish, then runs the hooks; nothing listens afterwards", async () => {
  const one = await start(), g = globalThis as { itemsClosed?: boolean };
  delete g.itemsClosed;
  const slow = one.request("GET", "/items/slow");
  await new Promise((r) => setTimeout(r, 120));
  const closed = one.close();
  assert.deepEqual(await (await slow).json(), { done: true });
  await closed;
  assert.equal(g.itemsClosed, true);
  await assert.rejects(one.request("GET", "/health/live"));
});

test("TLS, and mutual TLS when a client CA is configured", async () => {
  const ca = await newCa("internal"), server = await issue(ca, { cn: "api", dns: ["localhost"], ips: ["127.0.0.1"], usage: "server" }), client = await issue(ca, { cn: "edge", usage: "client" }), stranger = await issue(await newCa("other"), { cn: "x", usage: "client" });
  const file = (name: string, text: string): string => { writeFileSync(join(app.projectDir, name), text); return join(app.projectDir, name); };
  const tlsEnv = { ...issuer.env(), PSO_ENV: "test", PSO_LOG_LEVEL: "silent", PSO_HTTP_TLS_CERT_FILE: file("tls.crt", server.certPem), PSO_HTTP_TLS_KEY_FILE: file("tls.key", server.keyPem) };
  const call = (url: string, o: object) => new Promise<number | string>((ok) => { httpsRequest(`${url}/items/open`, { ca: ca.pem, agent: false, ...o }, (r) => { r.resume(); ok(r.statusCode ?? 0); }).on("error", (e: NodeJS.ErrnoException) => ok(e.code ?? "error")).end(); });
  const tls = await start(tlsEnv), mutual = await start({ ...tlsEnv, PSO_HTTP_TLS_CLIENT_CA_FILE: file("ca.crt", ca.pem) });
  try {
    assert.match(tls.url, /^https:/);
    assert.equal(await call(tls.url, {}), 200);
    assert.equal(await call(mutual.url, { cert: client.certPem, key: client.keyPem }), 200);
    for (const o of [{}, { cert: stranger.certPem, key: stranger.keyPem }]) assert.equal(typeof await call(mutual.url, o), "string", "refused before HTTP");
  } finally { await tls.close(); await mutual.close(); }
  await assert.rejects(start({ PSO_HTTP_TLS_CERT_FILE: "/nope.pem" }), /must be set together/);
});

const refused = async (sources: Record<string, string>, expected: RegExp, env: Record<string, string> = {}, config: object = {}): Promise<void> => {
  const f = appOf(sources, config);
  try { await assert.rejects(start(env, f), (e: Error & { diagnostics?: Array<{ code: string; message: string }> }) => { assert.match(`${e.message}\n${(e.diagnostics ?? []).map((d) => `${d.code} ${d.message}`).join("\n")}`, expected); return true; }); }
  finally { f.remove(); }
};
const PUBLIC = `security: { public: true }`;

test("start-up refuses routes without a policy, handlers that do not match, and unknown components", async () => {
  await refused(oneModule(`@Get("/a") a() { return 1; }`, `{ method: "GET", path: "/one/a", controller: c, action: "a" }`), /PSO_ROUTE/);
  await refused(oneModule(`@Get("/a") a() { return 1; }`, `{ method: "GET", path: "/one/b", controller: c, action: "a", ${PUBLIC} }`), /PSO_ROUTE/);
  await refused(oneModule(`@Get("/a") a() { return 1; }`, `{ method: "GET", path: "/one/a", controller: c, action: "a", filters: ["ghost"], ${PUBLIC} }`), /ghost/);
});

test("start-up refuses bodies that are not DTOs", async () => {
  const route = `{ method: "POST", path: "/one", controller: c, action: "a", ${PUBLIC} }`;
  await refused(oneModule(`@Post() a(@Body() b: object) { return b; }`, route), /PSO_DTO_REQUIRED OneController\.a has a @Body/);
  await refused(oneModule(`@Post() a(@Body(Other) b: Other) { return b; }`, route, { before: "class Other {}" }), /PSO_DTO_REQUIRED/);
});

test("start-up refuses the features this orchestrator does not have: Dispatch, Channels, uploads", async () => {
  const get = oneModule(`@Get("/a") a() { return 1; }`, `{ method: "GET", path: "/one/a", controller: c, action: "a", ${PUBLIC} }`);
  await refused(get, /PSO_FASTIFY_UNSUPPORTED PSO Dispatch .*--runtime pso/, { PSO_DISPATCH_ENABLED: "true" });
  await refused({ ...get, "dispatch/x.ts": "export {};" }, /PSO Dispatch/);
  await refused(get, /PSO Dispatch/, {}, { dispatch: { enabled: true } });
  await refused(oneModule(`@Get("/a") a() { return 1; }`, `{ method: "GET", path: "/one/a", controller: c, action: "a", ${PUBLIC} }`, { module: `, channels: [class X {}]` }), /PSO Channels/);
  await refused(oneModule(`@Post() a(@Body(Up) b: Up) { return 1; }`, `{ method: "POST", path: "/one", controller: c, action: "a", ${PUBLIC} }`, { before: `import { FileField } from "@pso/http"; @Dto() class Up { @FileField({ maxBytes: 10, types: ["image/png"] } as any) f!: any }` }), /a file upload \(OneController\.a\)/);
});

test("start-up refuses protected routes without token settings", async () => {
  const f = appOf(ITEMS);
  try { await assert.rejects(createTestOrchestrator({ appDir: f.appDir, workspaceFile, env: {} }), /security initialization failed/); } finally { f.remove(); }
});

test("a plugin sees every answer of an action, and cannot open a route", async () => {
  const seenBy: string[] = [];
  const one = await createTestOrchestrator({ appDir: app.appDir, workspaceFile, env: issuer.env(), configure: async (f) => {
    f.addHook("onSend", async (request, reply, payload) => { seenBy.push(`${request.url} ${reply.statusCode}`); reply.header("x-plugin", "1"); return payload; });
    await f.register(async (scope) => { scope.get("/backdoor", async () => ({ open: true })); });
  } });
  try {
    assert.equal((await one.request("GET", "/items/open")).headers.get("x-plugin"), "1");
    assert.deepEqual(seenBy, ["/items/open 200"]);
    await problem(await one.request("GET", "/backdoor"), 404, "PSO_HTTP_NOT_FOUND");
  } finally { await one.close(); }
  await assert.rejects(createTestOrchestrator({ appDir: app.appDir, workspaceFile, env: issuer.env(), configure: () => { throw new Error("bad plugin"); } }), /could not be created[\s\S]*bad plugin/);
});

test("the request and the reply of Fastify reach an action that asks for them; an error of a plugin is a problem", async () => {
  const r = await s.request("GET", "/items/native?x=1");
  assert.deepEqual([r.status, r.headers.get("x-url"), await r.json()], [206, "/items/native?x=1", { native: true }]);
  const one = await createTestOrchestrator({ appDir: app.appDir, workspaceFile, env: issuer.env(), configure: (f) => { f.addHook("preHandler", async (request) => { throw Object.assign(new Error("secret of the plugin"), request.url.endsWith("open") ? { statusCode: 400 } : {}); }); } });
  try {
    for (const [path, status, code] of [["/items/open", 400, "PSO_HTTP_BAD_REQUEST"], ["/items/native", 500, "PSO_INTERNAL_ERROR"]] as const) assert.doesNotMatch(JSON.stringify(await problem(await one.request("GET", path), status, code)), /secret/);
  } finally { await one.close(); }
});

test("start-up refuses a class this orchestrator does not give", async () => {
  const route = `{ method: "GET", path: "/one/a", controller: c, action: "a", ${PUBLIC} }`;
  await refused(oneModule(`constructor(private readonly u: Upstream) {} @Get("/a") a() { return 1; }`, route, { before: `import { Upstream } from "@pso/http";` }), /Upstream/);
});

test("the parts that do not depend on the web framework are those of @pso/nestjs", async () => {
  const { drift } = await import("../../../support/scripts/sync-orchestrators.mjs" as string) as { drift(): string[] };
  assert.deepEqual(drift(), [], "run node support/scripts/sync-orchestrators.mjs");
});
