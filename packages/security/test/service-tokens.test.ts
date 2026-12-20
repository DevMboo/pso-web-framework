import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceTokens, ServiceTokenError, SecurityConfigError, loadOAuthClientConfig, describeOAuthClient, requestToken, TOKEN_EXCHANGE_GRANT, ACCESS_TOKEN_TYPE, type OAuthClientSettings } from "../src/index.ts";

/**
 * Service credentials: OAuth 2.0 client credentials (RFC 6749 §4.4) and token exchange (RFC 8693), against a REAL local token endpoint
 * (an HTTP server on loopback; nothing of the HTTP layer is replaced).
 */

const dirs: string[] = [];
const servers: Server[] = [];
after(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const dir = (): string => { const d = mkdtempSync(join(tmpdir(), "pso-oauth-")); dirs.push(d); return d; };

interface Call { authorization: string | undefined; contentType: string | undefined; accept: string | undefined; form: Record<string, string> }
interface Idp { url: string; calls: Call[]; reply: (call: Call) => { status: number; body: unknown; delayMs?: number; headers?: Record<string, string> } }
async function idp(): Promise<Idp> {
  let n = 0;
  const o: Idp = { url: "", calls: [], reply: () => ({ status: 200, body: { access_token: `svc-${++n}`, token_type: "Bearer", expires_in: 300 } }) };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const call: Call = { authorization: req.headers["authorization"], contentType: req.headers["content-type"], accept: req.headers["accept"], form: Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8"))) };
      o.calls.push(call);
      const r = o.reply(call);
      setTimeout(() => { res.writeHead(r.status, { "content-type": "application/json", ...(r.headers ?? {}) }); res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body)); }, r.delayMs ?? 0);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  o.url = `http://127.0.0.1:${(server.address() as { port: number }).port}/oauth2/token`;
  return o;
}
const settings = (url: string, over: Partial<OAuthClientSettings> = {}): OAuthClientSettings => ({ tokenUri: new URL(url), clientId: "gateway client", clientSecret: "s3cr:t&=+", authMethod: "client_secret_basic", timeoutMs: 2000, refreshSkewMs: 30_000, cacheMaxEntries: 100, loopbackAllowed: true, privateAllowed: false, ...over });
const codes = (fn: () => unknown): string[] => { try { fn(); return []; } catch (e) { if (!(e instanceof SecurityConfigError)) throw e; return e.issues.map((i) => i.code); } };
const messages = (fn: () => unknown): string => { try { fn(); return ""; } catch (e) { return (e as Error).message; } };

test("client credentials: request shape, Basic client authentication (form-encoded parts), token obtained and cached", async () => {
  const s = await idp();
  const tokens = new ServiceTokens(settings(s.url));
  assert.equal(await tokens.clientCredentials({ scope: "users:read users:write", audience: "users-api", resource: "https://users.internal/" }), "svc-1");
  assert.equal(await tokens.clientCredentials({ scope: "users:read users:write", audience: "users-api", resource: "https://users.internal/" }), "svc-1", "served from the cache");
  assert.equal(s.calls.length, 1, "the second call did not reach the endpoint");
  const c = s.calls[0]!;
  assert.deepEqual(c.form, { grant_type: "client_credentials", scope: "users:read users:write", audience: "users-api", resource: "https://users.internal/" });
  assert.equal(c.contentType, "application/x-www-form-urlencoded");
  assert.equal(c.accept, "application/json");
  assert.equal(Buffer.from(c.authorization!.replace(/^Basic /, ""), "base64").toString("utf8"), "gateway+client:s3cr%3At%26%3D%2B", "RFC 6749 §2.3.1: each part form-urlencoded");
  // another set of parameters is another token
  assert.equal(await tokens.clientCredentials({ scope: "orders:read" }), "svc-2");
  assert.equal(s.calls.length, 2);
  assert.deepEqual(tokens.counters, { requests: 2, cacheHits: 1, failures: 0 });
  assert.doesNotMatch(JSON.stringify(tokens.describe()), /s3cr|svc-/, "the description carries neither the secret nor a token");
});

test("client_secret_post puts the client credentials in the body instead of a Basic header", async () => {
  const s = await idp();
  await new ServiceTokens(settings(s.url, { authMethod: "client_secret_post" })).clientCredentials();
  assert.equal(s.calls[0]!.authorization, undefined);
  assert.deepEqual(s.calls[0]!.form, { grant_type: "client_credentials", client_id: "gateway client", client_secret: "s3cr:t&=+" });
});

test("token exchange (RFC 8693): grant type, subject token and type, audience / resource / scope; cached per subject", async () => {
  const s = await idp();
  s.reply = (c) => ({ status: 200, body: { access_token: `x-${c.form["subject_token"]}`, issued_token_type: ACCESS_TOKEN_TYPE, token_type: "Bearer", expires_in: 120 } });
  const tokens = new ServiceTokens(settings(s.url));
  const p = { audience: "users-api", resource: "https://users.internal/api", scope: "users:read" };
  assert.equal(await tokens.exchange("caller-A", p), "x-caller-A");
  assert.equal(await tokens.exchange("caller-A", p), "x-caller-A");
  assert.equal(await tokens.exchange("caller-B", p), "x-caller-B");
  assert.equal(s.calls.length, 2, "one request per subject token");
  assert.deepEqual(s.calls[0]!.form, { grant_type: TOKEN_EXCHANGE_GRANT, subject_token: "caller-A", subject_token_type: "urn:ietf:params:oauth:token-type:access_token", audience: "users-api", resource: "https://users.internal/api", scope: "users:read" });
  assert.equal(TOKEN_EXCHANGE_GRANT, "urn:ietf:params:oauth:grant-type:token-exchange");
  assert.match(s.calls[0]!.authorization ?? "", /^Basic /, "the orchestrator authenticates itself as the client");
});

test("refresh before expiry: a token is renewed `refreshSkew` before expires_in; a lifetime within the skew is used once, never cached", async () => {
  const s = await idp();
  let now = 1_000_000;
  const tokens = new ServiceTokens(settings(s.url), { now: () => now });
  await tokens.clientCredentials();                  // expires_in 300 s, skew 30 s: usable until +270 s
  now += 269_000; await tokens.clientCredentials();
  assert.equal(s.calls.length, 1, "still fresh at 269 s");
  now += 1_000; assert.equal(await tokens.clientCredentials(), "svc-2", "renewed at 270 s, 30 s before it expires");
  assert.equal(s.calls.length, 2);
  // no expires_in: 60 s assumed
  s.reply = () => ({ status: 200, body: { access_token: "no-exp", token_type: "bearer" } });
  const t2 = new ServiceTokens(settings(s.url), { now: () => now });
  await t2.clientCredentials(); now += 29_000; await t2.clientCredentials();
  assert.equal(s.calls.length, 3); now += 1_000; await t2.clientCredentials(); assert.equal(s.calls.length, 4, "60 s - 30 s skew");
  // a lifetime shorter than the skew: used, not cached
  s.reply = () => ({ status: 200, body: { access_token: "short", token_type: "Bearer", expires_in: 10 } });
  const t3 = new ServiceTokens(settings(s.url), { now: () => now });
  assert.equal(await t3.clientCredentials(), "short"); assert.equal(await t3.clientCredentials(), "short");
  assert.equal(s.calls.length, 6); assert.equal(t3.size, 0);
});

test("an exchanged token is never cached beyond the subject token's own exp", async () => {
  const s = await idp();
  s.reply = () => ({ status: 200, body: { access_token: "x", token_type: "Bearer", expires_in: 3600 } });
  let now = Date.UTC(2026, 0, 1);
  const tokens = new ServiceTokens(settings(s.url), { now: () => now });
  const jwt = (exp: number): string => `${Buffer.from('{"alg":"ES256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ sub: "u", exp })).toString("base64url")}.sig`;
  const subject = jwt(now / 1000 + 100);           // the caller's token expires in 100 s (skew 30 s)
  await tokens.exchange(subject); now += 69_000; await tokens.exchange(subject);
  assert.equal(s.calls.length, 1);
  now += 1_000; await tokens.exchange(subject);
  assert.equal(s.calls.length, 2, "capped at the subject's exp minus the skew, not at expires_in");
});

test("single flight: concurrent calls for the same token share one request; failures are not cached", async () => {
  const s = await idp();
  s.reply = () => ({ status: 200, body: { access_token: "one", token_type: "Bearer", expires_in: 300 }, delayMs: 100 });
  const tokens = new ServiceTokens(settings(s.url));
  const all = await Promise.all(Array.from({ length: 20 }, () => tokens.clientCredentials({ scope: "a" })));
  assert.ok(all.every((t) => t === "one"));
  assert.equal(s.calls.length, 1);
  // a failing endpoint: shared failure, then a new attempt on the next call
  const s2 = await idp();
  let fail = true;
  s2.reply = () => (fail ? { status: 503, body: { error: "temporarily_unavailable", error_description: "secret detail" }, delayMs: 50 } : { status: 200, body: { access_token: "ok", token_type: "Bearer" } });
  const t2 = new ServiceTokens(settings(s2.url));
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => t2.clientCredentials()));
  assert.ok(results.every((r) => r.status === "rejected" && r.reason instanceof ServiceTokenError && r.reason.code === "status_503" && r.reason.oauthError === "temporarily_unavailable"));
  assert.ok(results.every((r) => r.status === "rejected" && !String((r.reason as Error).message).includes("secret detail")), "error_description is never kept");
  assert.equal(s2.calls.length, 1);
  fail = false;
  assert.equal(await t2.clientCredentials(), "ok", "the failure was not cached");
});

test("endpoint failures have stable codes: unreachable, timeout, refused client, redirect, wrong token type, invalid or oversized body", async () => {
  const s = await idp();
  const one = async (reply: Idp["reply"], over: Partial<OAuthClientSettings> = {}): Promise<string> => {
    s.reply = reply;
    try { await requestToken(settings(s.url, over), { grant_type: "client_credentials" }); return "ok"; } catch (e) { return e instanceof ServiceTokenError ? `${e.code}${e.oauthError ? `/${e.oauthError}` : ""}` : `unexpected ${(e as Error).message}`; }
  };
  assert.equal(await one(() => ({ status: 401, body: { error: "invalid_client" } })), "status_401/invalid_client");
  assert.equal(await one(() => ({ status: 302, body: "", headers: { location: "http://127.0.0.1:1/" } })), "redirect");
  assert.equal(await one(() => ({ status: 200, body: { access_token: "t", token_type: "N_A", issued_token_type: "urn:ietf:params:oauth:token-type:jwt" } })), "token_type");
  assert.equal(await one(() => ({ status: 200, body: { token_type: "Bearer" } })), "invalid_response");
  assert.equal(await one(() => ({ status: 200, body: { access_token: "has space", token_type: "Bearer" } })), "invalid_response");
  assert.equal(await one(() => ({ status: 200, body: { access_token: "t", token_type: "Bearer", expires_in: -5 } })), "invalid_response");
  assert.equal(await one(() => ({ status: 200, body: "not json" })), "invalid_response");
  assert.equal(await one(() => ({ status: 200, body: { access_token: "x".repeat(70_000), token_type: "Bearer" } })), "too_large");
  assert.equal(await one(() => ({ status: 200, body: { access_token: "t", token_type: "Bearer" }, delayMs: 500 }), { timeoutMs: 150 }), "timeout");
  // nothing listens there
  const closed = createServer(); await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r)); const port = (closed.address() as { port: number }).port; closed.close();
  await assert.rejects(requestToken(settings(`http://127.0.0.1:${port}/token`), { grant_type: "client_credentials" }), (e: ServiceTokenError) => e.code === "network");
  // the address policy also applies at request time
  await assert.rejects(requestToken(settings("http://127.0.0.1:9/token", { loopbackAllowed: false }), { grant_type: "client_credentials" }), (e: ServiceTokenError) => e.code === "blocked_address");
  await assert.rejects(requestToken(settings("https://idp.example/token"), { grant_type: "client_credentials" }, { resolver: async () => [{ address: "169.254.169.254", family: 4 }] }), (e: ServiceTokenError) => e.code === "blocked_address");
});

test("configuration: loaded from PSO_OAUTH_* and pso.config.json; refused when unsafe (http in production, credentials in the URL, literal secret in a file, private host)", () => {
  const d = dir();
  const base = { PSO_OAUTH_TOKEN_URI: "https://idp.example/oauth2/token", PSO_OAUTH_CLIENT_ID: "gw", PSO_OAUTH_CLIENT_SECRET: "hunter2-secret" };
  assert.equal(loadOAuthClientConfig({ projectDir: d, env: {} }), undefined, "nothing configured: no client");
  const ok = loadOAuthClientConfig({ projectDir: d, env: { ...base, PSO_OAUTH_REFRESH_SKEW_SECONDS: "10", PSO_OAUTH_AUTH_METHOD: "client_secret_post" } })!;
  assert.equal(ok.clientSecret, "hunter2-secret"); assert.equal(ok.refreshSkewMs, 10_000); assert.equal(ok.authMethod, "client_secret_post"); assert.equal(ok.timeoutMs, 3000);
  assert.doesNotMatch(JSON.stringify(describeOAuthClient(ok)), /hunter2/);
  // loopback http: development only
  assert.equal(loadOAuthClientConfig({ projectDir: d, env: { ...base, PSO_OAUTH_TOKEN_URI: "http://127.0.0.1:8080/token" } })!.loopbackAllowed, true);
  assert.deepEqual(codes(() => loadOAuthClientConfig({ projectDir: d, env: { ...base, PSO_OAUTH_TOKEN_URI: "http://127.0.0.1:8080/token", PSO_ENV: "production" } })), ["PSO_SEC_OAUTH_INSECURE"]);
  assert.deepEqual(codes(() => loadOAuthClientConfig({ projectDir: d, env: { ...base, PSO_OAUTH_TOKEN_URI: "http://idp.example/token" } })), ["PSO_SEC_OAUTH_INSECURE"]);
  assert.deepEqual(codes(() => loadOAuthClientConfig({ projectDir: d, env: { ...base, PSO_OAUTH_TOKEN_URI: "https://gw:pw@idp.example/token" } })), ["PSO_SEC_OAUTH_URI"]);
  assert.match(messages(() => loadOAuthClientConfig({ projectDir: d, env: { ...base, PSO_OAUTH_TOKEN_URI: "https://gw:pw@idp.example/token" } })), /credentials in the URL are not allowed/);
  // private and metadata addresses: refused unless the exact host:port is approved (https only); metadata never
  assert.deepEqual(codes(() => loadOAuthClientConfig({ projectDir: d, env: { ...base, PSO_OAUTH_TOKEN_URI: "https://10.0.0.5/token" } })), ["PSO_SEC_OAUTH_HOST"]);
  assert.equal(loadOAuthClientConfig({ projectDir: d, env: { ...base, PSO_OAUTH_TOKEN_URI: "https://10.0.0.5/token", PSO_OAUTH_PRIVATE_HOSTS: "10.0.0.5:443" } })!.privateAllowed, true);
  assert.deepEqual(codes(() => loadOAuthClientConfig({ projectDir: d, env: { ...base, PSO_OAUTH_TOKEN_URI: "https://169.254.169.254/token", PSO_OAUTH_PRIVATE_HOSTS: "169.254.169.254:443" } })), ["PSO_SEC_OAUTH_HOST"]);
  assert.deepEqual(codes(() => loadOAuthClientConfig({ projectDir: d, env: { ...base, PSO_OAUTH_PRIVATE_HOSTS: "*.internal" } })), ["PSO_SEC_OAUTH_PRIVATE_HOST"]);
  // the secret: required, exactly once, never a literal in a file
  assert.deepEqual(codes(() => loadOAuthClientConfig({ projectDir: d, env: { ...base, PSO_OAUTH_CLIENT_SECRET: "" } })), ["PSO_SEC_OAUTH_CLIENT"]);
  const secretFile = join(d, "client-secret"); writeFileSync(secretFile, "from-file-secret\n");
  assert.equal(loadOAuthClientConfig({ projectDir: d, env: { ...base, PSO_OAUTH_CLIENT_SECRET: "", PSO_OAUTH_CLIENT_SECRET_FILE: secretFile } })!.clientSecret, "from-file-secret");
  assert.deepEqual(codes(() => loadOAuthClientConfig({ projectDir: d, env: { ...base, PSO_OAUTH_CLIENT_SECRET_FILE: secretFile } })), ["PSO_SEC_OAUTH_CLIENT"], "both: refused");
  writeFileSync(join(d, "pso.config.json"), JSON.stringify({ security: { oauthClient: { uri: "https://idp.example/token", clientId: "gw", clientSecret: "hunter2-literal" } } }));
  const literal = messages(() => loadOAuthClientConfig({ projectDir: d, env: {} }));
  assert.match(literal, /PSO_CONFIG_PLAINTEXT_SECRET/);
  assert.doesNotMatch(literal, /hunter2/, "the refused value is never echoed");
  writeFileSync(join(d, "pso.config.json"), JSON.stringify({ security: { oauthClient: { uri: "https://idp.example/token", clientId: "gw", clientSecret: "${env:GW_SECRET}", timeoutMs: 1500 } } }));
  const ref = loadOAuthClientConfig({ projectDir: d, env: { GW_SECRET: "via-reference" } })!;
  assert.equal(ref.clientSecret, "via-reference"); assert.equal(ref.timeoutMs, 1500);
  assert.ok(codes(() => loadOAuthClientConfig({ projectDir: d, env: {} })).includes("PSO_SEC_ENV_MISSING"), "a reference to an unset variable is refused");
  rmSync(join(d, "pso.config.json"));
  // the remaining settings without a token endpoint, invalid numbers and methods
  assert.deepEqual(codes(() => loadOAuthClientConfig({ projectDir: d, env: { PSO_OAUTH_CLIENT_ID: "gw" } })), ["PSO_SEC_OAUTH"]);
  assert.deepEqual(codes(() => loadOAuthClientConfig({ projectDir: d, env: { ...base, PSO_OAUTH_TIMEOUT_MS: "fast" } })), ["PSO_SEC_NUMBER"]);
  assert.ok(codes(() => loadOAuthClientConfig({ projectDir: d, env: { ...base, PSO_OAUTH_AUTH_METHOD: "private_key_jwt" } })).length > 0);
  // no message ever carries the secret
  for (const env of [{ ...base, PSO_OAUTH_TOKEN_URI: "http://idp.example/token" }, { ...base, PSO_OAUTH_CLIENT_SECRET_FILE: secretFile }]) assert.doesNotMatch(messages(() => loadOAuthClientConfig({ projectDir: d, env })), /hunter2|from-file-secret/);
});
