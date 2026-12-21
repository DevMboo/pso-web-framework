// A service that calls another one directly (pso.infra.json services.<name>.calls): before 0.3.2 only the orchestrator received
// PSO_UPSTREAM_* and the contract refused them in a service's environment, so a native service (ASP.NET Core, Laravel, FastAPI,
// Django) could not reach another service in a container at all.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, plan, validateContract, type EngineHooks } from "../src/index.ts";

function workspace(infra: unknown, extra: Array<Record<string, unknown>> = []) {
  const root = mkdtempSync(join(tmpdir(), "pso-calls-"));
  writeFileSync(join(root, "pso.workspace.json"), JSON.stringify({ schemaVersion: 1, name: "shop", services: [
    { name: "gateway", path: "gateway", runtime: "node", role: "orchestrator", port: 3000, health: "/health/ready" },
    { name: "orders", path: "orders", runtime: "fastapi", role: "service", port: 8082, prefix: "/orders", health: "/health" },
    { name: "catalog", path: "catalog", runtime: "dotnet", role: "service", port: 8081, prefix: "/catalog", health: "/health" },
    { name: "audit", path: "audit", runtime: "laravel", role: "service", port: 8083, prefix: "/audit", health: "/health" },
    ...extra,
  ] }, null, 2));
  for (const d of ["gateway", "orders", "catalog", "audit", ...extra.map((s) => String(s["path"]))]) mkdirSync(join(root, d));
  writeFileSync(join(root, "pso.infra.json"), JSON.stringify(infra, null, 2));
  const hooks: EngineHooks = { frontends: () => ({ frontends: [], scopes: [] }) };
  return { root, hooks };
}
const BASE = { schemaVersion: 1, defaultEnvironment: "local", environments: { local: { kind: "development", domain: "pso.localhost", runtime: "docker", httpsPort: 8443 } } };
/** the environment block of one service in the generated compose file */
function serviceBlock(root: string, name: string): string {
  const compose = readFileSync(join(root, ".infra", "docker", "local", "compose.yml"), "utf8");
  const start = compose.indexOf(`\n  ${name}:\n`);
  assert.ok(start >= 0, `service ${name} in compose.yml`);
  const next = compose.slice(start + 1).search(/\n  [a-z][a-z0-9-]*:\n/);
  return next < 0 ? compose.slice(start) : compose.slice(start, start + 1 + next);
}

test("a service receives PSO_UPSTREAM_* for the services it calls, with its own client identity for a mutual-TLS target", () => {
  const { root, hooks } = workspace({ ...BASE, services: { orders: { calls: ["catalog", "audit"] }, catalog: { mtls: true } } });
  apply(root, { hooks });
  const orders = serviceBlock(root, "orders");
  assert.match(orders, /PSO_UPSTREAM_CATALOG: "?catalog:8081"?/);
  assert.match(orders, /PSO_UPSTREAM_CATALOG_PREFIX: "?\/catalog"?/);
  assert.match(orders, /PSO_UPSTREAM_CATALOG_TLS: "true"/);
  assert.match(orders, /PSO_UPSTREAM_CATALOG_TLS_CERT_FILE: "?\/run\/pso\/client\/tls\.crt"?/, "mutual TLS: orders presents a client certificate");
  assert.match(orders, /PSO_UPSTREAM_AUDIT: "?audit:8083"?/);
  assert.doesNotMatch(orders, /PSO_UPSTREAM_AUDIT_TLS_CERT_FILE/, "audit does not require a client certificate");
  assert.match(orders, /orders-client/, "its own client certificate is mounted, never the orchestrator's");
  assert.doesNotMatch(serviceBlock(root, "catalog"), /PSO_UPSTREAM_/, "a service that calls nothing receives no upstream");
  const cert = plan(root, undefined, hooks).resources.find((r) => r.id === "cert:orders-client");
  assert.equal(cert?.status, "ok", "a client certificate is issued for orders");
  assert.match(String(cert!.facts["names"]), /(^|,)orders(,|$)/);
  assert.equal(plan(root, undefined, hooks).resources.some((r) => r.id === "cert:audit-client"), false);
});

test("calls is checked against the workspace", () => {
  for (const [calls, re] of [[["billing"], /unknown service "billing"/], [["orders"], /it is the service itself/], [["gateway"], /reached through the edge/]] as const) {
    const { root, hooks } = workspace({ ...BASE, services: { orders: { calls } } });
    assert.throws(() => plan(root, undefined, hooks), (e: Error & { code?: string }) => re.test(e.message) && e.code === "PSO_INFRA_CALLS");
  }
  const codes = (c: unknown) => validateContract(c).filter((i) => i.severity === "error").map((i) => `${i.code} ${i.path}`);
  assert.deepEqual(codes({ ...BASE, services: { orders: { calls: "catalog" } } }), ["PSO_INFRA_CALLS $.services.orders.calls"]);
});

test("a service of a runtime without a client for other services (experimental Rust) is refused calls before anything is rendered; it can still be called", () => {
  const ledger = { name: "ledger", path: "ledger", runtime: "rust", role: "service", port: 8084, prefix: "/ledger", health: "/health/ready" };
  const refused = workspace({ ...BASE, services: { ledger: { calls: ["catalog"] } } }, [ledger]);
  assert.throws(() => plan(refused.root, undefined, refused.hooks), (e: Error & { code?: string; hint?: string }) =>
    /service "ledger" cannot call "catalog" directly: the PSO for Rust runtime has no client for calling other services yet/.test(e.message)
    && e.code === "PSO_INFRA_CALLS" && /through the orchestrator/.test(e.hint ?? ""));
  const called = workspace({ ...BASE, services: { orders: { calls: ["ledger"] } } }, [ledger]);
  apply(called.root, { hooks: called.hooks });
  assert.match(serviceBlock(called.root, "orders"), /PSO_UPSTREAM_LEDGER: "?ledger:8084"?/);
});

test("the upstream's address and TLS stay PSO's; how the application calls it is the application's", () => {
  const codes = (env: Record<string, string>) => validateContract({ ...BASE, services: { orders: { environment: env } } }).filter((i) => i.severity === "error").map((i) => i.code);
  for (const k of ["PSO_UPSTREAM_CATALOG", "PSO_UPSTREAM_CATALOG_TLS", "PSO_UPSTREAM_CATALOG_PREFIX", "PSO_UPSTREAM_CATALOG_TLS_CA_FILE"]) assert.deepEqual(codes({ [k]: "x" }), ["PSO_INFRA_ENV_RESERVED"], k);
  for (const k of ["PSO_UPSTREAM_CATALOG_AUTH", "PSO_UPSTREAM_CATALOG_AUTH_SCOPE", "PSO_UPSTREAM_CATALOG_RETRY_MAX_ATTEMPTS", "PSO_UPSTREAM_CATALOG_CIRCUIT_BREAKER"]) assert.deepEqual(codes({ [k]: "1" }), [], k);
});
