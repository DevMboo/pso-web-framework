import { test } from "node:test";
import assert from "node:assert/strict";
import type { WorkspaceConfig } from "@pso/core";
import { InfraError, containerGraph, dependencyCycle, renderCompose, resolveTopology, type FrontendInfo, type InfraContract } from "../src/index.ts";
import { renderEdge, renderProcessEnv } from "../src/render.ts";

// 0.3.2: several orchestrators in one workspace. The first one declared (the primary) keeps every name a single orchestrator has.
const ws: WorkspaceConfig = { schemaVersion: 1, name: "shop", services: [
  { name: "gateway", path: "gateway", runtime: "node", role: "orchestrator", port: 3000 },
  { name: "backoffice", path: "backoffice", runtime: "node", role: "orchestrator", port: 3001 },
  { name: "catalog", path: "catalog", runtime: "spring-boot", role: "service", port: 8081, prefix: "/catalog" },
] };
const one: WorkspaceConfig = { ...ws, services: ws.services.filter((s) => s.name !== "backoffice") };
const fei = (name: string, orchestrator: string, port: number): FrontendInfo => ({ name, port, authentication: "jwt", microfrontends: [], scopes: [], orchestrator, orchestratorBasePath: "/api", routes: [] });
const contract = (extra: Partial<InfraContract> = {}): InfraContract => ({ schemaVersion: 1, environments: { local: { kind: "development", domain: "pso.localhost", runtime: "docker", httpsPort: 8443 } }, services: { catalog: { mtls: true } }, ...extra }) as InfraContract;
const feis = [fei("fei-shop", "gateway", 4200), fei("fei-admin", "backoffice", 4300)];
const topo = (c = contract(), f = feis, w = ws) => resolveTopology(w, c, "local", f);
const serverOf = (conf: string, host: string): string => conf.split(/^server \{$/m).find((b) => b.includes(`server_name ${host};`)) ?? "";
/** The lines of one service in the compose file. */
const composeOf = (yml: string, name: string): string => { const l = yml.split("\n"), i = l.indexOf(`  ${name}:`); const j = l.findIndex((x, n) => n > i && /^ {0,2}\S/.test(x)); return l.slice(i, j).join("\n"); };
const refusal = (code: string, m: RegExp) => (e: unknown) => e instanceof InfraError && e.code === code && m.test(e.message);

test("each orchestrator has its own public API host; the primary keeps the API host", () => {
  const t = topo();
  assert.deepEqual(t.orchestrators.map((o) => [o.name, o.api?.host]), [["gateway", "api.pso.localhost"], ["backoffice", "backoffice.pso.localhost"]]);
  assert.equal(t.orchestrator?.name, "gateway");
  assert.ok(t.publicHosts.includes("backoffice.pso.localhost"), "its host is in the edge certificate and the hosts proposal");
  assert.equal(topo(contract({ services: { backoffice: { host: "ops" } } })).orchestrators[1]!.api!.host, "ops.pso.localhost");
});

test("the edge sends every shell, and every API host, to its own orchestrator", () => {
  const conf = renderEdge(topo());
  for (const [host, mine, other] of [["shop", "gateway:3000", "backoffice:3001"], ["api", "gateway:3000", "backoffice:3001"], ["admin", "backoffice:3001", "gateway:3000"], ["backoffice", "backoffice:3001", "gateway:3000"]] as const) {
    const block = serverOf(conf, `${host}.pso.localhost`);
    assert.match(block, new RegExp(`https://${mine}`), host);
    assert.ok(!block.includes(other), `${host} never reaches ${other}`);
  }
});

test("containers: both start behind the edge, reach the services with their own client identity, and do not share Redis names", () => {
  const t = topo(), yml = renderCompose(t, contract());
  const gw = composeOf(yml, "gateway"), bo = composeOf(yml, "backoffice");
  for (const [n, x] of [["gateway", gw], ["backoffice", bo]] as const) {
    assert.match(x, /PSO_UPSTREAM_CATALOG: "catalog:8081"/);
    assert.ok(x.includes(`${n}-client`), `${n} presents its own certificate to a mutual-TLS service`);
    assert.ok(!x.includes(`PSO_UPSTREAM_${n === "gateway" ? "BACKOFFICE" : "GATEWAY"}`), "an orchestrator is not an upstream");
  }
  assert.match(gw, /PSO_CHANNELS_ALLOWED_ORIGINS: "https:\/\/shop\.pso\.localhost:8443"/);
  assert.match(bo, /PSO_CHANNELS_ALLOWED_ORIGINS: "https:\/\/admin\.pso\.localhost:8443"/);
  assert.doesNotMatch(gw, /PSO_CHANNELS_REDIS_PREFIX|RATE_LIMIT_PREFIX/, "the primary keeps the defaults");
  assert.match(bo, /PSO_CHANNELS_REDIS_PREFIX: "pso:channels:backoffice"/);
  assert.match(bo, /RATE_LIMIT_PREFIX: "pso:rl:backoffice:"/);
  assert.match(renderProcessEnv(t, contract(), t.orchestrators[1]!), /^PSO_CHANNELS_REDIS_PREFIX=pso:channels:backoffice$/m);
  const g = containerGraph(t);
  assert.ok(g["edge"]!.includes("gateway") && g["edge"]!.includes("backoffice"));
  assert.equal(dependencyCycle(g), undefined);
});

test("the application's own Redis name wins", () => {
  const c = contract({ services: { backoffice: { environment: { PSO_CHANNELS_REDIS_PREFIX: "mine" } } } });
  const bo = composeOf(renderCompose(topo(c), c), "backoffice");
  assert.match(bo, /PSO_CHANNELS_REDIS_PREFIX: "mine"/);
  assert.equal(bo.split("PSO_CHANNELS_REDIS_PREFIX").length, 2);
});

test("ambiguous declarations are refused, never guessed", () => {
  assert.throws(() => topo(contract(), [fei("fei-shop", "nope", 4200)]), refusal("PSO_INFRA_UNKNOWN_SERVICE", /fei-shop names the orchestrator "nope"/));
  assert.throws(() => topo(contract({ frontends: { "fei-admin": { host: "shop", basePath: "/admin/" }, "fei-shop": { basePath: "/shop/" } } })), refusal("PSO_INFRA_HOST_CONFLICT", /different orchestrators/));
  assert.throws(() => topo(contract({ services: { backoffice: { host: "api" } } })), refusal("PSO_INFRA_HOST_CONFLICT", /both served on api/));
  assert.throws(() => topo(contract({ services: { backoffice: { host: "shop" } } })), refusal("PSO_INFRA_HOST_CONFLICT", /the API of backoffice/));
  assert.throws(() => topo(contract({ services: { gateway: { host: "x" } } })), refusal("PSO_INFRA_HOST", /api\.host/));
  assert.throws(() => topo(contract({ services: { catalog: { host: "x" } } })), refusal("PSO_INFRA_HOST", /only an orchestrator/));
});

test("a workspace with one orchestrator renders none of it", () => {
  const f = [fei("fei-shop", "gateway", 4200)];
  const t = topo(contract(), f, one), out = renderEdge(t) + renderCompose(t, contract());
  assert.doesNotMatch(out, /REDIS_PREFIX|RATE_LIMIT_PREFIX|API of/);
  assert.deepEqual(t.publicHosts, ["api.pso.localhost", "shop.pso.localhost"]);
});
