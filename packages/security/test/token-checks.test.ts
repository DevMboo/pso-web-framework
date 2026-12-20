import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import {
  loadSecurityConfig, SecurityConfigError, SecurityRuntime, SecurityInitError, JwtVerifier, PemKeyProvider, JwtGuard, describeConfig,
  TokenChecks, RevocationFile, IntrospectionCache, parseRevocationList, isRevoked, cacheUntil, type SecurityConfig, type IntrospectionSettings, type RevocationRedis,
} from "../src/index.ts";
import { ISS, AUD, tmp, keypair, pemOf, sign, writeFile, pemEnv } from "./helpers.ts";

const dirs: string[] = [];
const dir = () => { const d = tmp("pso-tc-"); dirs.push(d); return d; };
after(() => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* reaped by the OS */ } } });

interface Fixture { list: unknown; cases: Array<{ name: string; claims: Record<string, unknown>; revoked: boolean }>; invalid: Array<{ name: string; content: string }> }
const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "../../../support/fixtures/contracts/revocation/cases.json"), "utf8")) as Fixture;

const codes = (fn: () => unknown): string[] => { try { fn(); return []; } catch (e) { if (!(e instanceof SecurityConfigError)) throw e; return e.issues.map((i) => i.code); } };

// ------------------------------------------------------------------ a controllable RFC 7662 endpoint

interface Seen { method: string; url: string; contentType: string; accept: string; authorization: string; body: string }
interface Introspector { url: string; calls: Seen[]; set(o: Partial<State>): void; close(): Promise<void> }
interface State { status: number; body: string; delayMs: number; contentType: string }
async function introspectionServer(): Promise<Introspector> {
  const st: State = { status: 200, body: JSON.stringify({ active: true }), delayMs: 0, contentType: "application/json" };
  const calls: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      calls.push({ method: req.method ?? "", url: req.url ?? "", contentType: String(req.headers["content-type"] ?? ""), accept: String(req.headers["accept"] ?? ""), authorization: String(req.headers["authorization"] ?? ""), body: Buffer.concat(chunks).toString("utf8") });
      const respond = () => { if (res.destroyed) return; res.writeHead(st.status, { "content-type": st.contentType }); res.end(st.body); };
      if (st.delayMs > 0) setTimeout(respond, st.delayMs); else respond();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}/oauth2/introspect`, calls, set: (o) => Object.assign(st, o), close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

/** A PEM-verified runtime with the given extra environment (introspection / revocation variables). */
async function runtime(extra: Record<string, string>, checkDeps: Parameters<typeof SecurityRuntime.initialize>[0]["checkDeps"] = undefined, d = dir()) {
  const k = await keypair("ES256");
  const file = writeFile(d, "pub.pem", await pemOf(k));
  const rt = await SecurityRuntime.initialize({ projectDir: d, env: pemEnv(file, extra), register: false, sink: () => undefined, ...(checkDeps ? { checkDeps } : {}) });
  return { k, d, rt };
}
const req = (token: string) => ({ headers: { authorization: `Bearer ${token}` } }) as unknown as IncomingMessage;
const verdict = async (rt: SecurityRuntime, token: string): Promise<string> => { const r = await rt.authenticate(req(token)); return r.ok ? "OK" : r.reason; };
const introspectionEnv = (url: string, extra: Record<string, string> = {}): Record<string, string> => ({ PSO_JWT_INTROSPECTION_URI: url, PSO_JWT_INTROSPECTION_CLIENT_ID: "pso api", PSO_JWT_INTROSPECTION_CLIENT_SECRET: "s3cr3t:&=+", ...extra });

// ------------------------------------------------------------------ revocation list

test("revocation contract: every case of the shared fixture gets the recorded verdict; every invalid file is refused", () => {
  const list = parseRevocationList(JSON.stringify(fixture.list));
  assert.ok(fixture.cases.length >= 12);
  for (const c of fixture.cases) assert.equal(isRevoked(list, c.claims), c.revoked, c.name);
  for (const c of fixture.invalid) assert.throws(() => parseRevocationList(c.content), Error, c.name);
  assert.throws(() => parseRevocationList(JSON.stringify({ jti: Array.from({ length: 100_001 }, (_, i) => `j${i}`) })), /more than 100000/);
  assert.throws(() => parseRevocationList(JSON.stringify({ jti: ["x".repeat(513)] })), /at most 512/);
});

test("revocation file: a token is refused once its jti is listed, the file is reloaded on change and an invalid replacement keeps the last good list", async () => {
  const d = dir();
  const list = writeFile(d, "revoked.json", JSON.stringify({ jti: [] }));
  let now = Date.now();
  const { k, rt } = await runtime({ PSO_JWT_REVOCATION_FILE: list, PSO_JWT_REVOCATION_RELOAD_SECONDS: "1" }, { now: () => now }, d);
  try {
    const token = await sign(k, { extra: { jti: "tok-1" } });
    assert.equal(await verdict(rt, token), "OK");
    writeFileSync(list, JSON.stringify({ jti: ["tok-1"] }));
    utimesSync(list, new Date(), new Date(Date.now() + 2000));
    assert.equal(await verdict(rt, token), "OK", "not before the reload interval");
    now += 1000;
    assert.equal(await verdict(rt, token), "revoked", "reloaded after the interval");
    writeFileSync(list, "{ not json");
    utimesSync(list, new Date(), new Date(Date.now() + 4000));
    now += 1000;
    assert.equal(await verdict(rt, token), "revoked", "an invalid replacement is ignored: the last good list stays");
    rmSync(list);
    now += 1000;
    assert.equal(await verdict(rt, token), "revoked", "a deleted file keeps the last good list too");
    writeFileSync(list, JSON.stringify({ subjects: [{ sub: "user-1", issuedBefore: Math.floor(Date.now() / 1000) + 60 }] }));
    now += 1000;
    assert.equal(await verdict(rt, await sign(k, { extra: { jti: "tok-2" } })), "revoked", "subject + issued-before");
    assert.equal(rt.metrics.snapshot().failures["revoked"], 4);
    // the guard answers exactly what it answers for an expired token: the client cannot tell why
    const g = JwtGuard.create();
    const route = { module: "m", method: "GET", path: "/x", scopes: [], roleSets: [] };
    (globalThis as Record<symbol, unknown>)[Symbol.for("pso.security.runtime")] = rt;
    try { assert.deepEqual(await g(req(token), route), await g(req(await sign(k, { exp: Math.floor(Date.now() / 1000) - 600 })), route)); }
    finally { delete (globalThis as Record<symbol, unknown>)[Symbol.for("pso.security.runtime")]; }
  } finally { rt.close(); }
});

test("revocation file: start-up refuses a missing or invalid file; the reload unit is bounded", async () => {
  const d = dir();
  const pem = writeFile(d, "pub.pem", await pemOf(await keypair("ES256")));
  assert.ok(codes(() => loadSecurityConfig({ projectDir: d, env: pemEnv(pem, { PSO_JWT_REVOCATION_FILE: "nope.json" }) })).includes("PSO_SEC_REVOCATION_FILE"));
  writeFile(d, "bad.json", JSON.stringify({ users: [] }));
  try { loadSecurityConfig({ projectDir: d, env: pemEnv(pem, { PSO_JWT_REVOCATION_FILE: "bad.json" }) }); assert.fail(); } catch (e) { assert.match((e as Error).message, /PSO_SEC_REVOCATION_FILE.*unknown key "users"/); }
  assert.ok(codes(() => loadSecurityConfig({ projectDir: d, env: pemEnv(pem, { PSO_JWT_REVOCATION_RELOAD_SECONDS: "5" }) })).includes("PSO_SEC_REVOCATION"), "no effect without a file");
  writeFile(d, "ok.json", "{}");
  assert.ok(codes(() => loadSecurityConfig({ projectDir: d, env: pemEnv(pem, { PSO_JWT_REVOCATION_FILE: "ok.json", PSO_JWT_REVOCATION_RELOAD_SECONDS: "0" }) })).includes("PSO_CONFIG_INVALID_VALUE"));
  const f = new RevocationFile(join(d, "nope.json"), 1000);
  assert.throws(() => f.init(), SecurityInitError);
});

test("revocation set in Redis (needs PSO_TEST_REDIS_URL): SISMEMBER on the jti; a failure is closed unless onFailure is open", async (t) => {
  // without a server the policy is still exercised through a client that fails
  const failing: RevocationRedis = { sismember: async () => { throw new Error("down"); } };
  const pemDir = dir();
  const base = { PSO_JWT_REVOCATION_REDIS_URL: "redis://127.0.0.1:1/0" };
  const closed = await runtime(base, { redis: failing }, pemDir);
  try { assert.equal(await verdict(closed.rt, await sign(closed.k, { extra: { jti: "x" } })), "revocation_unavailable"); } finally { closed.rt.close(); }
  const open = await runtime({ ...base, PSO_JWT_REVOCATION_ON_FAILURE: "open" }, { redis: failing });
  try { assert.equal(await verdict(open.rt, await sign(open.k, { extra: { jti: "x" } })), "OK"); } finally { open.rt.close(); }
  assert.ok(codes(() => loadSecurityConfig({ projectDir: pemDir, environment: "production", env: pemEnv(join(pemDir, "pub.pem"), { PSO_JWT_REVOCATION_REDIS_URL: "redis://redis.internal:6379" }) })).includes("PSO_SEC_REVOCATION_REDIS"), "TLS for a remote Redis in production");

  const url = process.env["PSO_TEST_REDIS_URL"];
  if (!url) { t.diagnostic("PSO_TEST_REDIS_URL is not set: the real-Redis part is skipped"); return; }
  const key = `pso:test:revoked:${process.pid}`;
  const { Redis } = (await import("ioredis" as string)) as { Redis: new (u: string) => { sadd(k: string, m: string): Promise<number>; del(k: string): Promise<number>; quit(): Promise<unknown> } };
  const admin = new Redis(url);
  const { k, rt } = await runtime({ PSO_JWT_REVOCATION_REDIS_URL: url, PSO_JWT_REVOCATION_REDIS_KEY: key });
  try {
    const token = await sign(k, { extra: { jti: "redis-1" } });
    assert.equal(await verdict(rt, token), "OK");
    await admin.sadd(key, "redis-1");
    assert.equal(await verdict(rt, token), "revoked", "shared set: visible at once to every instance");
    assert.equal(await verdict(rt, await sign(k, { extra: { jti: "redis-2" } })), "OK");
  } finally { rt.close(); await admin.del(key); await admin.quit(); }
});

// ------------------------------------------------------------------ introspection configuration

test("introspection config: https only (loopback http outside production), client authentication required, secrets never echoed or read from files", async () => {
  const d = dir();
  const pem = writeFile(d, "pub.pem", await pemOf(await keypair("ES256")));
  const SECRET = "VERY-SECRET-CLIENT-VALUE";
  const env = (extra: Record<string, string>) => pemEnv(pem, { PSO_JWT_INTROSPECTION_CLIENT_ID: "api", PSO_JWT_INTROSPECTION_CLIENT_SECRET: SECRET, ...extra });
  const c = (extra: Record<string, string>, environment?: string) => codes(() => loadSecurityConfig({ projectDir: d, env: env(extra), ...(environment ? { environment } : {}) }));
  assert.deepEqual(c({ PSO_JWT_INTROSPECTION_URI: "https://idp.test/oauth2/introspect" }), []);
  assert.deepEqual(c({ PSO_JWT_INTROSPECTION_URI: "http://127.0.0.1:9/introspect" }), [], "loopback http in development");
  assert.ok(c({ PSO_JWT_INTROSPECTION_URI: "http://127.0.0.1:9/introspect" }, "production").includes("PSO_SEC_INTROSPECTION_INSECURE"));
  assert.ok(c({ PSO_JWT_INTROSPECTION_URI: "http://idp.test/introspect" }).includes("PSO_SEC_INTROSPECTION_INSECURE"));
  assert.ok(c({ PSO_JWT_INTROSPECTION_URI: "https://169.254.169.254/introspect" }).includes("PSO_SEC_INTROSPECTION_HOST"));
  assert.ok(c({ PSO_JWT_INTROSPECTION_URI: "https://10.0.0.5/introspect" }).includes("PSO_SEC_INTROSPECTION_HOST"));
  assert.deepEqual(c({ PSO_JWT_INTROSPECTION_URI: "https://10.0.0.5:8443/introspect", PSO_JWT_INTROSPECTION_PRIVATE_HOSTS: "10.0.0.5:8443" }), [], "approved private identity provider");
  assert.ok(c({ PSO_JWT_INTROSPECTION_URI: `https://api:${SECRET}@idp.test/introspect` }).includes("PSO_SEC_INTROSPECTION_URI"));
  assert.ok(c({ PSO_JWT_INTROSPECTION_URI: "https://idp.test/i", PSO_JWT_INTROSPECTION_ON_FAILURE: "maybe" }).includes("PSO_CONFIG_INVALID_VALUE"));
  assert.ok(c({ PSO_JWT_INTROSPECTION_URI: "https://idp.test/i", PSO_JWT_INTROSPECTION_TIMEOUT_MS: "60000" }).includes("PSO_CONFIG_INVALID_VALUE"));
  assert.ok(c({ PSO_JWT_INTROSPECTION_URI: "https://idp.test/i", PSO_JWT_INTROSPECTION_TIMEOUT_MS: "2s" }).includes("PSO_SEC_NUMBER"));
  assert.ok(c({ PSO_JWT_INTROSPECTION_TIMEOUT_MS: "500" }).includes("PSO_SEC_INTROSPECTION"), "a setting without the endpoint has no effect: refused");
  assert.ok(codes(() => loadSecurityConfig({ projectDir: d, env: pemEnv(pem, { PSO_JWT_INTROSPECTION_URI: "https://idp.test/i" }) })).includes("PSO_SEC_INTROSPECTION_CLIENT"), "client id and secret are required");
  const secretFile = writeFile(d, "client-secret", `${SECRET}\n`);
  assert.ok(c({ PSO_JWT_INTROSPECTION_URI: "https://idp.test/i", PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE: secretFile }).includes("PSO_SEC_INTROSPECTION_CLIENT"), "both secret forms");
  const fromFile = loadSecurityConfig({ projectDir: d, env: pemEnv(pem, { PSO_JWT_INTROSPECTION_URI: "https://idp.test/i", PSO_JWT_INTROSPECTION_CLIENT_ID: "api", PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE: secretFile }) });
  assert.equal(fromFile.authentication.checks.introspection?.clientSecret, SECRET, "the secret file is read and trimmed");
  assert.ok(!JSON.stringify(describeConfig(fromFile)).includes(SECRET), "describe() never shows the secret");
  assert.equal((describeConfig(fromFile)["authentication"] as Record<string, Record<string, unknown>>)["introspection"]!["onFailure"], "closed", "fail closed by default");

  // a literal secret in a configuration file is refused (and not echoed); a ${env:NAME} reference and a secret file path are accepted
  writeFileSync(join(d, "pso.config.json"), JSON.stringify({ security: { authentication: { introspection: { uri: "https://idp.test/i", clientId: "api", clientSecret: SECRET } } } }));
  try { loadSecurityConfig({ projectDir: d, env: pemEnv(pem) }); assert.fail("must throw"); }
  catch (e) { assert.ok(e instanceof SecurityConfigError); assert.match(e.message, /PSO_CONFIG_PLAINTEXT_SECRET/); assert.ok(!e.message.includes(SECRET), "the secret value is never echoed"); }
  writeFileSync(join(d, "pso.config.json"), JSON.stringify({ security: { authentication: { introspection: { uri: "https://idp.test/i", clientId: "api", clientSecret: "${env:IDP_SECRET}", onFailure: "open", cacheTtlSeconds: 30 } } } }));
  const ref = loadSecurityConfig({ projectDir: d, env: { ...pemEnv(pem), IDP_SECRET: SECRET } });
  assert.equal(ref.authentication.checks.introspection?.clientSecret, SECRET);
  assert.equal(ref.authentication.checks.introspection?.onFailure, "open");
  assert.equal(ref.authentication.checks.introspection?.cacheTtlMs, 30_000);
  writeFileSync(join(d, "pso.config.json"), JSON.stringify({ security: { authentication: { introspection: { uri: "https://idp.test/i", clientId: "api", clientSecretFile: "client-secret" } } } }));
  assert.equal(loadSecurityConfig({ projectDir: d, env: pemEnv(pem) }).authentication.checks.introspection?.clientSecret, SECRET, "a secret FILE path is not a secret");
  rmSync(join(d, "pso.config.json"));
});

// ------------------------------------------------------------------ introspection behaviour against a local endpoint

test("introspection: an active token passes; the request is an RFC 7662 POST with client authentication; inactive is refused", async () => {
  const idp = await introspectionServer();
  const { k, rt } = await runtime(introspectionEnv(idp.url));
  try {
    const token = await sign(k);
    assert.equal(await verdict(rt, token), "OK");
    assert.equal(idp.calls.length, 1);
    const call = idp.calls[0]!;
    assert.equal(call.method, "POST");
    assert.equal(call.url, "/oauth2/introspect");
    assert.equal(call.contentType, "application/x-www-form-urlencoded");
    assert.equal(call.accept, "application/json");
    const form = new URLSearchParams(call.body);
    assert.equal(form.get("token"), token);
    assert.equal(form.get("token_type_hint"), "access_token");
    // RFC 6749 2.3.1: id and secret are form-encoded before Basic encoding
    assert.equal(call.authorization, `Basic ${Buffer.from("pso+api:s3cr3t%3A%26%3D%2B").toString("base64")}`);

    idp.set({ body: JSON.stringify({ active: false }) });
    assert.equal(await verdict(rt, await sign(k)), "inactive");
    idp.set({ body: JSON.stringify({ active: true, sub: "someone-else" }) });
    assert.equal(await verdict(rt, await sign(k)), "inactive", "the endpoint speaks of another subject");
    // local validation comes first: a bad token never reaches the endpoint
    const before = idp.calls.length;
    assert.equal(await verdict(rt, await sign(k, { aud: "other" })), "bad_audience");
    assert.equal(idp.calls.length, before);
  } finally { rt.close(); await idp.close(); }
});

test("introspection failure policy: timeout, 5xx and malformed answers are refused when closed (default) and accepted when open; inactive is always refused", async () => {
  const idp = await introspectionServer();
  const closed = await runtime(introspectionEnv(idp.url, { PSO_JWT_INTROSPECTION_TIMEOUT_MS: "300" }));
  const open = await runtime(introspectionEnv(idp.url, { PSO_JWT_INTROSPECTION_TIMEOUT_MS: "300", PSO_JWT_INTROSPECTION_ON_FAILURE: "open" }));
  try {
    idp.set({ delayMs: 1500 });
    const t0 = Date.now();
    assert.equal(await verdict(closed.rt, await sign(closed.k)), "introspection_unavailable");
    assert.ok(Date.now() - t0 < 1200, "the timeout bounds the wait");
    assert.equal(await verdict(open.rt, await sign(open.k)), "OK");
    idp.set({ delayMs: 0 });
    for (const answer of [{ status: 503, body: "{}" }, { status: 500, body: "{}" }, { status: 401, body: "{}" }, { status: 302, body: "" }, { status: 200, body: "<html>" }, { status: 200, body: JSON.stringify({ active: "true" }) }, { status: 200, body: JSON.stringify({ active: true, pad: "x".repeat(70_000) }) }]) {
      idp.set(answer);
      assert.equal(await verdict(closed.rt, await sign(closed.k)), "introspection_unavailable", JSON.stringify(answer).slice(0, 60));
      assert.equal(await verdict(open.rt, await sign(open.k)), "OK", JSON.stringify(answer).slice(0, 60));
    }
    // failures are never cached: the same token is introspected again
    idp.set({ status: 503, body: "{}" });
    const token = await sign(closed.k);
    const n = idp.calls.length;
    await verdict(closed.rt, token); await verdict(closed.rt, token);
    assert.equal(idp.calls.length, n + 2);
    idp.set({ status: 200, body: JSON.stringify({ active: false }) });
    assert.equal(await verdict(open.rt, await sign(open.k)), "inactive", "open never accepts an inactive token");
    const unreachable = await runtime(introspectionEnv("http://127.0.0.1:1/introspect"));
    try { assert.equal(await verdict(unreachable.rt, await sign(unreachable.k)), "introspection_unavailable"); } finally { unreachable.rt.close(); }
  } finally { closed.rt.close(); open.rt.close(); await idp.close(); }
});

test("introspection cache: results are reused, never past the token's exp, bounded in size; failures are not cached", async () => {
  const idp = await introspectionServer();
  let now = Date.now();
  const { k, rt } = await runtime(introspectionEnv(idp.url, { PSO_JWT_INTROSPECTION_CACHE_TTL_SECONDS: "3600" }), { now: () => now });
  try {
    const exp = Math.floor(now / 1000) + 120;
    const token = await sign(k, { exp });
    assert.equal(await verdict(rt, token), "OK");
    assert.equal(await verdict(rt, token), "OK");
    assert.equal(idp.calls.length, 1, "the second verification is served from the cache");
    now = exp * 1000 + 1; // past the token's exp, although the TTL is an hour: the entry is gone
    idp.set({ body: JSON.stringify({ active: false }) });
    const checks = (rt as unknown as { checks: TokenChecks }).checks;
    const payload = { sub: "user-1", exp: exp + 3600 };
    assert.equal(await checks.check(token, payload), "inactive", "the endpoint is asked again once the token's exp has passed");
    assert.equal(idp.calls.length, 2);
    assert.equal(await checks.check(token, payload), "inactive");
    assert.equal(idp.calls.length, 2, "inactive results are cached too");
  } finally { rt.close(); await idp.close(); }

  // the TTL computation: the smallest of the configured TTL, the token's exp and the response's exp
  const t = 1_800_000_000_000;
  assert.equal(cacheUntil(t, 60_000, t / 1000 + 3600), t + 60_000);
  assert.equal(cacheUntil(t, 3_600_000, t / 1000 + 30), t + 30_000);
  assert.equal(cacheUntil(t, 3_600_000, t / 1000 + 300, t / 1000 + 10), t + 10_000);
  assert.equal(cacheUntil(t, 0, t / 1000 + 300), t, "TTL 0: nothing is cached");
  const cache = new IntrospectionCache(3);
  for (let i = 0; i < 5; i++) cache.set(`k${i}`, { active: true, expiresAt: t + 1000 }, t);
  assert.equal(cache.size, 3, "bounded");
  assert.equal(cache.get("k0", t), undefined, "the oldest entries are evicted first");
  assert.ok(cache.get("k4", t));
  assert.equal(cache.get("k4", t + 1000), undefined, "never served at or after its expiry");
  cache.set("expired", { active: true, expiresAt: t }, t);
  assert.equal(cache.get("expired", t), undefined);
});

test("introspection and revocation together: the revocation list is consulted first and a revoked token never reaches the endpoint", async () => {
  const idp = await introspectionServer();
  const d = dir();
  const list = writeFile(d, "revoked.json", JSON.stringify({ jti: ["gone"] }));
  const { k, rt } = await runtime({ ...introspectionEnv(idp.url), PSO_JWT_REVOCATION_FILE: list }, undefined, d);
  try {
    assert.equal(await verdict(rt, await sign(k, { extra: { jti: "gone" } })), "revoked");
    assert.equal(idp.calls.length, 0);
    assert.equal(await verdict(rt, await sign(k, { extra: { jti: "fine" } })), "OK");
    assert.equal(idp.calls.length, 1);
    const described = JSON.stringify(rt.describe());
    assert.ok(!described.includes("s3cr3t"), "describe() never carries the client secret");
    assert.match(described, /"revoked":1/);
  } finally { rt.close(); await idp.close(); }
});

test("a verifier without checks is unchanged (no endpoint, no file)", async () => {
  const d = dir();
  const k = await keypair("ES256");
  const cfg: SecurityConfig = loadSecurityConfig({ projectDir: d, env: pemEnv(writeFile(d, "pub.pem", await pemOf(k))) });
  assert.deepEqual(cfg.authentication.checks, {});
  const keys = new PemKeyProvider(cfg.authentication.key as Extract<SecurityConfig["authentication"]["key"], { kind: "pem" }>, cfg.authentication.algorithms);
  await keys.init();
  const v = new JwtVerifier(cfg.authentication, keys, new TokenChecks(cfg.authentication.checks));
  const r = await v.verifyAuthorization(`Bearer ${await sign(k)}`);
  assert.ok(r.ok);
  void ISS; void AUD; void ({} as IntrospectionSettings);
});
