import { request as httpRequest } from "node:http";
import type { ServiceDecl } from "@pso/core";
import type { ServiceDispatch } from "./dispatch-static.ts";

/**
 * `pso dispatch:health`: the Dispatch health of the RUNNING services, as each runtime reports it about itself. `dispatch:doctor` checks
 * the configuration and connects to the broker from this machine; this asks the services: is your adapter connected, and what have
 * you published, consumed, retried and dead-lettered? Nothing is inferred: a value a service does not report is null, with the reason.
 *
 * Where each runtime reports it:
 *   orchestrator (Node)            GET /health/ready (checks.dispatch, public) and GET /_pso/telemetry (counters, needs PSO_DIAGNOSTICS_TOKEN)
 *   Spring Boot                    GET /actuator/health/dispatch (the "dispatch" health component); counters go to OpenTelemetry/Micrometer
 *   ASP.NET Core, FastAPI, Django  GET /health/ready (checks.dispatch) and GET /metrics (pso_dispatch_*_total)
 *   Laravel                        not over HTTP: the web process does not hold the broker connection (the dispatch worker does)
 */
export type DispatchHealthState = "up" | "down" | "unreachable" | "not-exposed" | "disabled";
export interface DispatchCounters { published: number | null; consumed: number | null; failed: number | null; retried: number | null; deadLettered: number | null }
export interface DispatchHealthRow {
  service: string; runtime: string; provider: string; state: DispatchHealthState; detail: string; source: string | null; counters: DispatchCounters | null; countersNote: string | null;
}

type Fetched = { status: number; body: string } | { error: string };
/** One local GET, bounded in time and size. Services run on this machine under `pso dev` (the same addresses `pso services:health` uses). */
export function localGet(port: number, path: string, headers: Record<string, string> = {}, timeoutMs = 2500): Promise<Fetched> {
  return new Promise((resolve) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", timeout: timeoutMs, headers: { accept: "application/json, text/plain", ...headers } }, (res) => {
      const chunks: Buffer[] = []; let size = 0;
      res.on("data", (c: Buffer) => { size += c.length; if (size > 1_048_576) { req.destroy(); resolve({ error: "response too large" }); } else chunks.push(c); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => resolve({ error: (e as NodeJS.ErrnoException).code ?? e.message }));
    req.end();
  });
}

const json = (s: string): any => { try { return JSON.parse(s); } catch { return undefined; } };
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Reads `pso_dispatch_*_total` from a Prometheus text exposition (the native runtimes' /metrics). Absent series stay null. */
export function countersFromPrometheus(text: string): DispatchCounters | null {
  const value = (name: string): number | null => {
    const m = new RegExp(`^${name}(?:\\{[^}]*\\})?\\s+([0-9.eE+-]+)\\s*$`, "m").exec(text);
    return m ? Number(m[1]) : null;
  };
  const c = { published: value("pso_dispatch_published_total"), consumed: value("pso_dispatch_consumed_total"), failed: value("pso_dispatch_failed_total"), retried: value("pso_dispatch_retried_total"), deadLettered: value("pso_dispatch_dead_lettered_total") };
  return Object.values(c).every((v) => v === null) ? null : c;
}

/** checks.dispatch of a readiness body (`{status, checks: {dispatch: {status, detail}}}`), or undefined when the service reports none. */
function readinessDispatch(body: string): { up: boolean; detail: string } | undefined {
  const d = json(body)?.checks?.dispatch;
  if (!d || typeof d.status !== "string") return undefined;
  return { up: d.status.toUpperCase() === "UP", detail: typeof d.detail === "string" && d.detail ? d.detail : d.status.toUpperCase() };
}

const NATIVE = new Set(["dotnet", "fastapi", "django"]);

export async function dispatchHealthOf(d: ServiceDispatch, s: ServiceDecl, env: NodeJS.ProcessEnv = process.env, get = localGet): Promise<DispatchHealthRow> {
  const row = (state: DispatchHealthState, detail: string, source: string | null, counters: DispatchCounters | null = null, countersNote: string | null = null): DispatchHealthRow =>
    ({ service: d.service, runtime: d.runtime, provider: d.provider, state, detail, source, counters, countersNote });
  if (!d.enabled) return row("disabled", "dispatch is not enabled for this service", null);
  if (d.runtime === "laravel") return row("not-exposed", "the Laravel web process does not hold the broker connection; the dispatch worker does. `pso dispatch:doctor` tests the broker from this machine", null);
  const unreachable = (path: string, e: string) => row("unreachable", `no answer on 127.0.0.1:${s.port}${path} (${e}); is the service running?`, path);

  if (d.runtime === "spring-boot") {
    const path = "/actuator/health/dispatch";
    const r = await get(s.port, path);
    if ("error" in r) return unreachable(path, r.error);
    if (r.status === 404) return row("not-exposed", "the service answers but has no \"dispatch\" health component: its PSO starter predates it, or management.health.dispatch.enabled=false", path);
    const status = json(r.body)?.status;
    if (typeof status !== "string") return row("not-exposed", `unexpected answer from ${path} (HTTP ${r.status})`, path);
    return row(status.toUpperCase() === "UP" ? "up" : "down", status.toUpperCase() === "UP" ? "the adapter reports the broker reachable" : "the adapter reports the broker unreachable", path, null,
      "Spring exports the counters as Micrometer meters (pso.dispatch.*) through OpenTelemetry, not over HTTP");
  }

  const ready = await get(s.port, "/health/ready");
  if ("error" in ready) return unreachable("/health/ready", ready.error);
  const check = readinessDispatch(ready.body);
  if (!check) return row("not-exposed", `the service answers but its readiness (HTTP ${ready.status}) has no dispatch check`, "/health/ready");
  const state: DispatchHealthState = check.up ? "up" : "down";

  if (NATIVE.has(d.runtime)) {
    const m = await get(s.port, "/metrics");
    const counters = "error" in m || m.status !== 200 ? null : countersFromPrometheus(m.body);
    return row(state, check.detail, "/health/ready", counters, counters ? null : "the service's /metrics has no pso_dispatch_* series");
  }
  // the orchestrator: counters come from its diagnostics endpoint, which needs the same token the service was started with
  const token = env["PSO_DIAGNOSTICS_TOKEN"];
  if (!token) return row(state, check.detail, "/health/ready", null, "set PSO_DIAGNOSTICS_TOKEN (the service's own) to read the counters from /_pso/telemetry");
  const t = await get(s.port, "/_pso/telemetry", { authorization: `Bearer ${token}` });
  if ("error" in t || t.status !== 200) return row(state, check.detail, "/health/ready", null, "error" in t ? `the diagnostics endpoint did not answer (${t.error})` : t.status === 401 ? "the service rejected PSO_DIAGNOSTICS_TOKEN: the tokens differ" : `the diagnostics endpoint answered HTTP ${t.status}`);
  const m = json(t.body)?.dispatch?.metrics;
  const counters = m ? { published: num(m.published), consumed: num(m.consumed), failed: num(m.failed), retried: num(m.retried), deadLettered: num(m.deadLettered) } : null;
  return row(state, check.detail, "/health/ready", counters, counters ? null : "the diagnostics endpoint reports no dispatch counters");
}

export function formatDispatchHealth(rows: DispatchHealthRow[]): string {
  if (rows.length === 0) return "no service declares Dispatch: nothing to check";
  const c = (v: number | null) => (v === null ? "-" : String(v));
  return [
    ...rows.map((r) => {
      const head = `${r.state.toUpperCase().padEnd(12)} ${r.service} (${r.runtime}, ${r.provider}): ${r.detail}`;
      const counters = r.counters ? `\n             published ${c(r.counters.published)}  consumed ${c(r.counters.consumed)}  failed ${c(r.counters.failed)}  retried ${c(r.counters.retried)}  dead-lettered ${c(r.counters.deadLettered)}` : "";
      return head + counters + (r.countersNote ? `\n             counters: ${r.countersNote}` : "");
    }),
    "",
    "Consumer lag and dead-letter depth are not reported: the runtimes do not export them.",
  ].join("\n");
}
