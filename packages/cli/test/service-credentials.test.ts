import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { buildGateway, expectProblem, type Gw } from "./gw-fixture.ts";

/**
 * Service credentials in a generated, compiled orchestrator: `Upstream.forward` on a guarded route to an upstream configured with
 * `PSO_UPSTREAM_USERS_AUTH`, against a REAL token endpoint and a REAL upstream on loopback (nothing of the HTTP layer is replaced).
 */

const servers: Server[] = [];
let g: Gw | undefined;
after(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } g?.dispose(); });
async function listen(handler: Parameters<typeof createServer>[1]): Promise<number> {
  const s = createServer(handler); servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as { port: number }).port;
}

test("forward(): client credentials and token exchange replace the caller's token; an identity provider failure is 503 and nothing reaches the upstream; unsafe configuration stops start-up", { timeout: 400_000 }, async () => {
  g = await buildGateway("pso-svc-cred-");
  const forms: Array<{ form: Record<string, string>; authorization: string | undefined }> = [];
  let idpStatus = 200;
  const idpPort = await listen((req, res) => {
    let b = ""; req.on("data", (c: Buffer) => { b += c; }); req.on("end", () => {
      const form = Object.fromEntries(new URLSearchParams(b));
      forms.push({ form, authorization: req.headers["authorization"] });
      res.writeHead(idpStatus, { "content-type": "application/json" });
      res.end(JSON.stringify(idpStatus !== 200 ? { error: "server_error" } : { access_token: form["grant_type"] === "client_credentials" ? "svc-token" : "exchanged-token", token_type: "Bearer", expires_in: 300 }));
    });
  });
  const seen: Array<string | undefined> = [];
  const upPort = await listen((req, res) => { seen.push(req.headers["authorization"]); res.writeHead(200, { "content-type": "application/json" }); res.end("[]"); });
  const base = { RATE_LIMIT_PER_MINUTE: "0", PSO_UPSTREAM_USERS: `127.0.0.1:${upPort}`, PSO_OAUTH_TOKEN_URI: `http://127.0.0.1:${idpPort}/oauth2/token`, PSO_OAUTH_CLIENT_ID: "gateway", PSO_OAUTH_CLIENT_SECRET: "gw-secret-value" };

  // client credentials: the orchestrator's own token, obtained once
  let x = await g.start({ ...base, PSO_UPSTREAM_USERS_AUTH: "client-credentials", PSO_UPSTREAM_USERS_AUTH_SCOPE: "users:read" });
  try {
    for (let i = 0; i < 2; i++) assert.equal((await fetch(x.url("/customers"), { headers: x.auth })).status, 200);
    assert.deepEqual(seen, ["Bearer svc-token", "Bearer svc-token"], "the upstream receives the service token, never the caller's");
    assert.equal(forms.length, 1, "cached");
    assert.deepEqual(forms[0]!.form, { grant_type: "client_credentials", scope: "users:read" });
    assert.equal(Buffer.from(forms[0]!.authorization!.slice(6), "base64").toString(), "gateway:gw-secret-value");
    seen.length = 0;
    await fetch(x.url("/customers/ping"), { headers: x.auth });
    assert.deepEqual(seen, [undefined], "a public route never carries credentials upstream");
    assert.doesNotMatch(x.logs(), /gw-secret-value|svc-token/, "neither the secret nor the token is logged");
  } finally { x.child.kill("SIGKILL"); }

  // token exchange: the verified caller token is the subject token
  seen.length = 0; forms.length = 0;
  x = await g.start({ ...base, PSO_UPSTREAM_USERS_AUTH: "token-exchange", PSO_UPSTREAM_USERS_AUTH_AUDIENCE: "users-api", PSO_UPSTREAM_USERS_AUTH_RESOURCE: "https://users.internal/", PSO_UPSTREAM_USERS_AUTH_SCOPE: "users:read" });
  try {
    assert.equal((await fetch(x.url("/customers"), { headers: x.auth })).status, 200);
    assert.deepEqual(seen, ["Bearer exchanged-token"]);
    assert.deepEqual(forms[0]!.form, { grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", subject_token: g.token, subject_token_type: "urn:ietf:params:oauth:token-type:access_token", audience: "users-api", resource: "https://users.internal/", scope: "users:read" });
    assert.equal((await fetch(x.url("/customers"))).status, 401, "no caller token: the guard answers, nothing is exchanged");
    assert.equal(forms.length, 1);
    assert.doesNotMatch(x.logs(), /exchanged-token/);
  } finally { x.child.kill("SIGKILL"); }

  // the identity provider fails: 503, and the upstream is not called
  seen.length = 0; idpStatus = 500;
  x = await g.start({ ...base, PSO_UPSTREAM_USERS_AUTH: "client-credentials" });
  try {
    await expectProblem(await fetch(x.url("/customers"), { headers: x.auth }), 503, "PSO_UPSTREAM_UNAVAILABLE");
    assert.deepEqual(seen, []);
    assert.match(x.logs(), /service token could not be obtained.*status_500/);
  } finally { x.child.kill("SIGKILL"); idpStatus = 200; }

  // refused configuration, nothing started, no secret in the message
  const refused = async (env: Record<string, string>, why: RegExp): Promise<void> => {
    await assert.rejects(g!.start({ ...base, PSO_UPSTREAM_USERS_AUTH: "client-credentials", ...env }), (e: Error) => { assert.match(e.message, why); assert.doesNotMatch(e.message, /gw-secret-value/); return true; });
  };
  await refused({ PSO_OAUTH_TOKEN_URI: "", PSO_OAUTH_CLIENT_ID: "", PSO_OAUTH_CLIENT_SECRET: "" }, /uses service credentials .*\(PSO_OAUTH_TOKEN_URI\) is not configured/);
  await refused({ PSO_ENV: "production" }, /development-only exception and is disabled in production/);
  await refused({ PSO_OAUTH_TOKEN_URI: "https://gw:pw@idp.example/token" }, /credentials in the URL are not allowed/);
  await refused({ PSO_OAUTH_CLIENT_SECRET: "" }, /client secret is required/);
});
