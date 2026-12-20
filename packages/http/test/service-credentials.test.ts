import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { ServiceTokens, type OAuthClientSettings } from "@pso/security";
import { Upstream, UpstreamClient, UpstreamCallError, UpstreamCredentials, loadUpstreamPolicy, loadUpstreams, checkServiceCredentialTransport, problemKindOf } from "../src/index.ts";

/**
 * UpstreamClient with service credentials (http.upstreams.<name>.auth): a REAL token endpoint and a REAL upstream on loopback.
 * Calls are made outside a request (a lifecycle hook or a background job: the orchestrator calling on its own behalf).
 */

const servers: Server[] = [];
after(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } });
async function listen(handler: Parameters<typeof createServer>[1]): Promise<number> {
  const s = createServer(handler); servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as { port: number }).port;
}

test("client credentials: the token is obtained once, attached to every call, and the upstream never sees another credential", async () => {
  const forms: Array<Record<string, string>> = [];
  let idpStatus = 200;
  const idpPort = await listen((req, res) => {
    let b = ""; req.on("data", (c: Buffer) => { b += c; }); req.on("end", () => {
      forms.push(Object.fromEntries(new URLSearchParams(b)));
      res.writeHead(idpStatus, { "content-type": "application/json" });
      res.end(JSON.stringify(idpStatus === 200 ? { access_token: `svc-token-${forms.length}`, token_type: "Bearer", expires_in: 300 } : { error: "invalid_client" }));
    });
  });
  const seen: Array<string | undefined> = [];
  const upPort = await listen((req, res) => { seen.push(req.headers["authorization"]); res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":true}'); });

  const env = { PSO_UPSTREAM_USERS: `127.0.0.1:${upPort}`, PSO_UPSTREAM_USERS_AUTH: "client-credentials", PSO_UPSTREAM_USERS_AUTH_SCOPE: "users:read", PSO_UPSTREAM_USERS_AUTH_AUDIENCE: "users-api" };
  const map = loadUpstreams(undefined, env);
  assert.deepEqual([...map.keys()], ["users"], "the _AUTH* variables are policy variables, not upstreams");
  const problems: string[] = [];
  const policy = loadUpstreamPolicy("users", env, undefined, problems);
  assert.deepEqual(problems, []);
  assert.deepEqual(policy.auth, { mode: "client-credentials", scope: "users:read", audience: "users-api" });
  Upstream.services = new Map([["users", { ...map.get("users")!, policy }]]);
  const s: OAuthClientSettings = { tokenUri: new URL(`http://127.0.0.1:${idpPort}/token`), clientId: "gateway", clientSecret: "gw-secret", authMethod: "client_secret_basic", timeoutMs: 2000, refreshSkewMs: 30_000, cacheMaxEntries: 10, loopbackAllowed: true, privateAllowed: false };
  UpstreamCredentials.tokens = new ServiceTokens(s);
  const client = new UpstreamClient();

  assert.deepEqual(await client.get("users", "/a"), { ok: true });
  assert.deepEqual(await client.get("users", "/b"), { ok: true });
  assert.deepEqual(seen, ["Bearer svc-token-1", "Bearer svc-token-1"], "attached to the outbound call, from the cache the second time");
  assert.deepEqual(forms, [{ grant_type: "client_credentials", scope: "users:read", audience: "users-api" }]);
  // explicit opt-out, and the caller's token is never what such an upstream receives
  await client.get("users", "/c", { credentials: "none" });
  assert.equal(seen[2], undefined);
  await assert.rejects(client.get("users", "/d", { credentials: "caller" }), (e: UpstreamCallError) => e.kind === "policy" && /never the caller's/.test(e.message));

  // the identity provider refuses: the upstream is not called, the error maps to 503 upstream_unavailable
  idpStatus = 401;
  UpstreamCredentials.tokens = new ServiceTokens(s);
  const before = seen.length;
  await assert.rejects(client.get("users", "/e"), (e: UpstreamCallError) => {
    assert.equal(e.kind, "credentials"); assert.match(e.message, /status_401/); assert.equal(problemKindOf(e), "upstream_unavailable");
    assert.doesNotMatch(e.message, /gw-secret/);
    return true;
  });
  assert.equal(seen.length, before, "nothing was sent to the upstream");

  // token exchange needs the caller of a current request
  Upstream.services = new Map([["users", { ...map.get("users")!, policy: { ...policy, auth: { mode: "token-exchange", audience: "users-api" } } }]]);
  await assert.rejects(client.get("users", "/f"), (e: UpstreamCallError) => e.kind === "policy" && /token exchange/.test(e.message));
  assert.equal(seen.length, before);
  UpstreamCredentials.tokens = undefined;
});

test("auth policy: values validated at start-up, and a service token never travels in clear text between hosts", () => {
  const p = (env: Record<string, string>): string[] => { const out: string[] = []; const pol = loadUpstreamPolicy("users", env, undefined, out); checkServiceCredentialTransport("users", env["HOST"] ?? "127.0.0.1", pol, out); return out; };
  assert.deepEqual(p({ PSO_UPSTREAM_USERS_AUTH: "token-exchange", PSO_UPSTREAM_USERS_AUTH_RESOURCE: "https://users.internal/api" }), []);
  assert.match(p({ PSO_UPSTREAM_USERS_AUTH: "password" }).join(), /must be "none", "client-credentials" or "token-exchange"/);
  assert.match(p({ PSO_UPSTREAM_USERS_AUTH: "client-credentials", PSO_UPSTREAM_USERS_AUTH_SCOPE: 'a "b"' }).join(), /scope/);
  assert.match(p({ PSO_UPSTREAM_USERS_AUTH: "client-credentials", PSO_UPSTREAM_USERS_AUTH_RESOURCE: "users#x" }).join(), /absolute URI without a fragment/);
  assert.match(p({ PSO_UPSTREAM_USERS_AUTH_SCOPE: "users:read" }).join(), /no effect without auth.mode/);
  assert.match(p({ PSO_UPSTREAM_USERS_AUTH: "client-credentials", HOST: "users.internal", PSO_UPSTREAM_USERS_ALLOW_PLAINTEXT: "true" }).join(), /never travels in clear text between hosts/);
  assert.deepEqual(p({ PSO_UPSTREAM_USERS_AUTH: "client-credentials", HOST: "users.internal", PSO_UPSTREAM_USERS_TLS: "true" }), []);
});
