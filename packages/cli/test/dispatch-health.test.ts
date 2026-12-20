import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { ServiceDecl } from "@pso/core";
import { dispatchHealthOf, countersFromPrometheus, formatDispatchHealth } from "../src/dispatch-health.ts";
import type { ServiceDispatch } from "../src/dispatch-static.ts";
import { unusedPort } from "./helpers.ts";

/** `pso dispatch:health` asks each running service, over the endpoints its runtime already serves, and invents nothing. */
const servers: Server[] = [];
after(() => { for (const s of servers) s.close(); });

async function service(routes: Record<string, (auth: string | undefined) => { status: number; body: string; type?: string }>): Promise<number> {
  const server = createServer((req, res) => {
    const r = routes[req.url ?? ""];
    if (!r) { res.writeHead(404); res.end(); return; }
    const out = r(req.headers["authorization"]);
    res.writeHead(out.status, { "content-type": out.type ?? "application/json" }); res.end(out.body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return (server.address() as { port: number }).port;
}
const decl = (name: string, port: number, runtime: string): ServiceDecl => ({ name, port, runtime, path: name, role: runtime === "node" ? "orchestrator" : "service" }) as unknown as ServiceDecl;
const disp = (service: string, runtime: string, enabled = true): ServiceDispatch => ({ service, runtime, provider: "redis", enabled, installed: "redis", events: [], consumers: [], findings: [], configured: {} }) as unknown as ServiceDispatch;
const ready = (status: "UP" | "DOWN", detail = "redis: PONG") => () => ({ status: status === "UP" ? 200 : 503, body: JSON.stringify({ status, checks: { dispatch: { status, detail } } }) });

test("Spring: the Actuator component decides up or down; a missing component is reported, never read as healthy", async () => {
  let up = true;
  const port = await service({ "/actuator/health/dispatch": () => ({ status: up ? 200 : 503, body: JSON.stringify({ status: up ? "UP" : "DOWN" }) }) });
  const r1 = await dispatchHealthOf(disp("orders", "spring-boot"), decl("orders", port, "spring-boot"));
  assert.equal(r1.state, "up"); assert.equal(r1.counters, null); assert.match(r1.countersNote!, /OpenTelemetry/);
  up = false;
  assert.equal((await dispatchHealthOf(disp("orders", "spring-boot"), decl("orders", port, "spring-boot"))).state, "down");
  const old = await service({ "/actuator/health": () => ({ status: 200, body: '{"status":"UP"}' }) });
  const r3 = await dispatchHealthOf(disp("legacy", "spring-boot"), decl("legacy", old, "spring-boot"));
  assert.equal(r3.state, "not-exposed", "an overall UP says nothing about the broker");
});

test("native runtimes: readiness gives the state, /metrics the counters, and absent series stay unknown", async () => {
  const port = await service({
    "/health/ready": ready("UP"),
    "/metrics": () => ({ status: 200, type: "text/plain", body: "# HELP x\npso_dispatch_published_total 7\npso_dispatch_consumed_total 5\npso_dispatch_failed_total 1\npso_dispatch_dead_lettered_total 1\nhttp_requests_total 9\n" }),
  });
  const r = await dispatchHealthOf(disp("billing", "fastapi"), decl("billing", port, "fastapi"));
  assert.equal(r.state, "up"); assert.equal(r.detail, "redis: PONG");
  assert.deepEqual(r.counters, { published: 7, consumed: 5, failed: 1, retried: null, deadLettered: 1 }, "retried is not reported by this runtime: null, not 0");
  const down = await service({ "/health/ready": ready("DOWN", "redis: ConnectionError") });
  assert.equal((await dispatchHealthOf(disp("billing", "dotnet"), decl("billing", down, "dotnet"))).state, "down");
  const noCheck = await service({ "/health/ready": () => ({ status: 200, body: '{"status":"UP","checks":{}}' }) });
  assert.equal((await dispatchHealthOf(disp("billing", "django"), decl("billing", noCheck, "django"))).state, "not-exposed");
});

test("orchestrator: the counters need the service's own diagnostics token; without it the state is still read", async () => {
  const token = "t".repeat(40);
  const port = await service({
    "/health/ready": ready("UP"),
    "/_pso/telemetry": (auth) => (auth === `Bearer ${token}` ? { status: 200, body: JSON.stringify({ dispatch: { metrics: { published: 3, consumed: 2, failed: 0, retried: 1, deadLettered: 0 } } }) } : { status: 401, body: "{}" }),
  });
  const without = await dispatchHealthOf(disp("gateway", "node"), decl("gateway", port, "node"), {});
  assert.equal(without.state, "up"); assert.equal(without.counters, null); assert.match(without.countersNote!, /PSO_DIAGNOSTICS_TOKEN/);
  const wrong = await dispatchHealthOf(disp("gateway", "node"), decl("gateway", port, "node"), { PSO_DIAGNOSTICS_TOKEN: "x".repeat(40) });
  assert.match(wrong.countersNote!, /tokens differ/);
  const ok = await dispatchHealthOf(disp("gateway", "node"), decl("gateway", port, "node"), { PSO_DIAGNOSTICS_TOKEN: token });
  assert.deepEqual(ok.counters, { published: 3, consumed: 2, failed: 0, retried: 1, deadLettered: 0 });
});

test("a stopped service is unreachable, a disabled one is not probed, Laravel says why it cannot answer over HTTP", async () => {
  const port = await unusedPort();
  const r = await dispatchHealthOf(disp("orders", "spring-boot"), decl("orders", port, "spring-boot"));
  assert.equal(r.state, "unreachable"); assert.match(r.detail, /is the service running/);
  assert.equal((await dispatchHealthOf(disp("orders", "spring-boot", false), decl("orders", port, "spring-boot"))).state, "disabled");
  const l = await dispatchHealthOf(disp("shop", "laravel"), decl("shop", port, "laravel"));
  assert.equal(l.state, "not-exposed"); assert.match(l.detail, /dispatch worker/);
  const text = formatDispatchHealth([r, l]);
  assert.match(text, /^UNREACHABLE\s+orders/m);
  assert.match(text, /Consumer lag and dead-letter depth are what the service last read from its broker/);
});

test("Prometheus parsing reads only the PSO dispatch series", () => {
  assert.equal(countersFromPrometheus("http_requests_total 3\n"), null);
  assert.deepEqual(countersFromPrometheus('pso_dispatch_published_total{service="a"} 2\n'), { published: 2, consumed: null, failed: null, retried: null, deadLettered: null });
});
