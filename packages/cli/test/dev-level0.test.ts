import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { WorkspaceConfig } from "@pso/core";
import { startDev } from "../src/dev.ts";
import { pso, tmp, unusedPort } from "./helpers.ts";

/**
 * Level 0 (0.3.2): `pso dev` in a workspace without pso.infra.json gives every service a development identity (PSO creates the key,
 * the session serves the key set on loopback), and `pso dev:token` signs tokens the services verify. Security stays on: the services
 * verify real signatures; a service with its own key source, a production PSO_ENV or a declared infrastructure keep what they have.
 */
const write = (f: string, text: string): void => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };

// a service that records its identity settings, fetches the key set it was given, and answers its health check
const SERVICE = `const http = require("node:http"); const fs = require("node:fs");
const keys = ["PSO_JWT_ISSUER","PSO_JWT_AUDIENCE","PSO_JWT_JWKS_URI","PSO_JWT_ALGORITHMS","PSO_JWT_PUBLIC_KEY_FILE"];
const seen = Object.fromEntries(keys.map((k) => [k, process.env[k] ?? null]));
const start = () => http.createServer((q, r) => { r.writeHead(200); r.end("ok"); }).listen(Number(process.env.PORT), "127.0.0.1");
if (!process.env.PSO_JWT_JWKS_URI) { fs.writeFileSync("seen.json", JSON.stringify(seen)); start(); }
else fetch(process.env.PSO_JWT_JWKS_URI).then((r) => r.text()).then((jwks) => { fs.writeFileSync("seen.json", JSON.stringify({ ...seen, jwks })); start(); });
`;

test("pso dev (level 0): each service gets the development identity and can fetch the key set; a token from pso dev:token verifies against it", { timeout: 120_000 }, async () => {
  const root = tmp("pso-level0-");
  const ports = { api: await unusedPort(), own: await unusedPort(), prod: await unusedPort() };
  for (const n of ["api", "own", "prod"]) write(join(root, n, "service.cjs"), SERVICE);
  write(join(root, "own", ".env"), "PSO_JWT_PUBLIC_KEY_FILE=keys/mine.pem\n");
  write(join(root, "prod", ".env"), "PSO_ENV=production\n");
  const config: WorkspaceConfig = { schemaVersion: 1, name: "shop", services: (["api", "own", "prod"] as const).map((name) => ({ name, path: name, runtime: "node" as const, port: ports[name], health: "/", dev: { command: [process.execPath, "service.cjs"] } })) };
  writeFileSync(join(root, "pso.workspace.json"), JSON.stringify(config));
  const lines: string[] = [];
  const session = await startDev({ root, config, devIdentity: true, readyTimeoutMs: 30_000, log: (l) => lines.push(l), env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "PSO_ENV")) });  // the session itself names no environment: each service's own files decide
  let jwksUri = "";
  try {
    const seen = (n: string) => JSON.parse(readFileSync(join(root, n, "seen.json"), "utf8")) as Record<string, string | null>;
    const api = seen("api");
    assert.equal(api["PSO_JWT_ISSUER"], "urn:pso:dev:shop"); assert.equal(api["PSO_JWT_AUDIENCE"], "shop"); assert.equal(api["PSO_JWT_ALGORITHMS"], "ES256");
    jwksUri = api["PSO_JWT_JWKS_URI"]!;
    assert.match(jwksUri, /^http:\/\/127\.0\.0\.1:\d+\/\.well-known\/jwks\.json$/, "loopback only");
    // a token signed by `pso dev:token` verifies with the key set the service received
    const t = await pso(root, "dev:token", "--scopes", "products:read");
    assert.equal(t.code, 0, t.out + t.err);
    const token = t.out.trim(); const [h, b, s] = token.split(".");
    const jwk = (JSON.parse(api["jwks"]!) as { keys: Array<Record<string, string>> }).keys[0]!;
    assert.ok(verify("sha256", Buffer.from(`${h}.${b}`), { key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(s!, "base64url")));
    // the service's own key source wins: no identity setting of PSO is mixed in
    const own = seen("own");
    assert.equal(own["PSO_JWT_PUBLIC_KEY_FILE"], "keys/mine.pem"); assert.equal(own["PSO_JWT_JWKS_URI"], null); assert.equal(own["PSO_JWT_ISSUER"], null);
    // a service told it runs in production never receives the development identity
    const prod = seen("prod");
    assert.equal(prod["PSO_JWT_JWKS_URI"], null); assert.equal(prod["PSO_JWT_ISSUER"], null);
    const said = lines.join("\n");
    assert.match(said, /development identity: signing key created in \.infra\/identity\/dev\//);
    assert.match(said, /\[pso\] own: development identity not applied: the application selects its own key source/);
    assert.match(said, /\[pso\] prod: development identity not applied: PSO_ENV is "production"/);
    // only the key set is served
    assert.equal((await fetch(jwksUri.replace("/.well-known/jwks.json", "/signing-key.pem"))).status, 404);
  } finally { await session.stop(); }
  await assert.rejects(fetch(jwksUri, { signal: AbortSignal.timeout(2000) }), "the key server stops with the session");
});

test("pso dev:token: every scope of the orchestrator's routes by default, --scopes and --ttl validated, refused when pso.infra.json declares the identity", { timeout: 120_000 }, async () => {
  const base = tmp("pso-devtoken-");
  assert.equal((await pso(base, "create", "workspace", "loja")).code, 0);
  const root = join(base, "loja");
  assert.equal((await pso(root, "create", "orchestrator", "gateway", "--runtime", "pso")).code, 0);
  const j = await pso(root, "dev:token", "--json");
  assert.equal(j.code, 0, j.out + j.err);
  const r = JSON.parse(j.out) as { token: string; scopes: string[]; issuer: string; audience: string };
  assert.deepEqual(r.scopes, ["products:read", "products:write"], "the reference CRUD's scopes");
  assert.equal(r.issuer, "urn:pso:dev:loja");
  assert.equal((await pso(root, "dev:token", "--ttl", "10")).code, 1);
  assert.equal((await pso(root, "dev:token", "--ttl", "1h")).code, 1);
  assert.equal((await pso(root, "dev:token", "--scopes", "bad scope")).code, 1);
  writeFileSync(join(root, "pso.infra.json"), JSON.stringify({ schemaVersion: 1, environments: { local: { kind: "development", domain: "loja.localhost" } } }));
  const refused = await pso(root, "dev:token");
  assert.equal(refused.code, 1); assert.match(refused.out + refused.err, /pso infra:token/);
});
