import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { loadWorkspace } from "@pso/core";
import { workPath } from "@pso/infra";
import { redact } from "@pso/testing/diff";
import { psoTestingState, selectTargets } from "./testing/engine.ts";
import { listRunIds, loadRun } from "./testing/export.ts";
import { CATEGORIES, type TestReport } from "./testing/report.ts";
import { scrub } from "./studio-data.ts";

/**
 * The Testing Center of Studio. It implements no test logic: a run is the `pso test --events` command a developer would type (the same
 * engine, runners, report and history), and everything shown comes from that command's events and from the recorded runs.
 *
 * Reading (projects, history, a run, a source excerpt) is always available. Starting and cancelling a run changes nothing outside the
 * workspace's own report directories, but it executes the projects' test code: it is OFF unless Studio was started with `--testing`
 * (or `--ops`). Boundaries: project names taken from the workspace (never free text), a fixed argument grammar, one run at a time,
 * bounded live output, secrets redacted, source excerpts only from files inside a project of the workspace.
 */
const NAME = /^[a-z][a-z0-9-]{0,62}$/;
const FILTER = /^[\w .:#*()\-/[\]]{1,120}$/;
const MAX_LOG = 600;

export interface LiveRun {
  id: string | null;
  startedAt: string;
  args: string[];
  projects: Array<{ project: string; kind: string; runtime: string; framework: string; category: string; status: "queued" | "running" | string; counts?: Record<string, number>; durationMs?: number }>;
  log: Array<{ project: string; line: string }>;
  /** how many lines were dropped from the start of `log` (bounded): line n of the run is log[n - logBase] */
  logBase: number;
  finished: boolean;
  status?: string;
  exitCode?: number | null;
  cancelled?: boolean;
}

const killTree = (pid: number): void => {
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  else { try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch { /* gone */ } } }
};

export class StudioTesting {
  readonly #o: { root: string; enabled: boolean; cli: string };
  #child: ChildProcess | undefined;
  #live: LiveRun | undefined;
  constructor(o: { root: string; enabled: boolean; cli: string }) { this.#o = o; }

  get enabled(): boolean { return this.#o.enabled; }

  /** Every testable project of the workspace, whether PSO Testing is installed in it, and the recorded runs (newest first). */
  overview(): unknown {
    const { config } = loadWorkspace(this.#o.root);
    if (!config) return { error: "invalid workspace" };
    const targets = selectTargets(this.#o.root, config, { all: true });
    const runs = listRunIds(this.#o.root).slice(0, 50).map((id) => loadRun(this.#o.root, id)).filter((r): r is TestReport => !!r);
    return {
      enabled: this.#o.enabled,
      categories: CATEGORIES,
      running: this.#live && !this.#live.finished ? { id: this.#live.id } : null,
      projects: targets.map((t) => {
        const last = runs.flatMap((r) => r.projects.filter((p) => p.project === t.name).map((p) => ({ run: r.id, at: r.startedAt, status: p.status, counts: p.counts, coverage: p.coverage && "lines" in p.coverage ? p.coverage.lines?.percent ?? null : null, category: p.category })))[0];
        return { name: t.name, kind: t.kind, runtime: t.runtime, framework: t.framework, psoTesting: psoTestingState(t), path: relative(this.#o.root, t.dir).split(sep).join("/"), last: last ?? null };
      }),
      history: runs.map((r) => ({ id: r.id, startedAt: r.startedAt, durationMs: r.durationMs, status: r.status, counts: r.counts, categories: r.request.categories, projects: r.request.projects, coverage: r.request.coverage })),
    };
  }

  run(id: string): unknown {
    if (!/^\d{14}-[0-9a-f]{8}$/.test(id)) return { error: "unknown run" };
    return loadRun(this.#o.root, id) ?? { error: "unknown run" };
  }

  live(since: number): unknown {
    const l = this.#live;
    if (!l) return { live: null };
    const from = Math.max(0, (Number.isInteger(since) ? since : 0) - l.logBase);
    return { live: { ...l, log: l.log.slice(from), next: l.logBase + l.log.length } };
  }

  /** Lines around `line` of a file inside one project of the workspace (for a failure's location). */
  source(project: string, file: string, line: number): unknown {
    const { config } = loadWorkspace(this.#o.root);
    if (!config || !NAME.test(project)) return { error: "unknown project" };
    const t = selectTargets(this.#o.root, config, { all: true }).find((x) => x.name === project);
    if (!t) return { error: "unknown project" };
    if (!file || isAbsolute(file) || file.includes("\0") || file.split(/[\\/]/).some((s) => s === ".." || s === "node_modules" || s === ".env" || s.startsWith(".env."))) return { error: "file outside the project" };
    let real: string, root: string;
    try { root = realpathSync(t.dir); real = realpathSync(resolve(root, file)); } catch { return { error: "file not found" }; }
    const rel = relative(root, real);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return { error: "file outside the project" };
    const st = statSync(real);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return { error: "not a source file" };
    const buf = Buffer.alloc(st.size); const fd = openSync(real, "r"); try { readSync(fd, buf, 0, st.size, 0); } finally { closeSync(fd); }
    if (buf.includes(0)) return { error: "not a text file" };
    const lines = buf.toString("utf8").split(/\r?\n/);
    const at = Number.isInteger(line) && line > 0 ? Math.min(line, lines.length) : 1;
    const from = Math.max(1, at - 6), to = Math.min(lines.length, at + 6);
    return { project, file: rel.split(sep).join("/"), line: at, from, lines: lines.slice(from - 1, to).map((s) => redact(s).slice(0, 400)) };
  }

  start(body: Record<string, unknown>): { status: number; body: unknown } {
    if (!this.#o.enabled) return { status: 403, body: { error: "test runs are disabled", hint: "start Studio with `pso studio --testing`" } };
    if (this.#live && !this.#live.finished) return { status: 409, body: { error: "a test run is in progress", id: this.#live.id } };
    const { config } = loadWorkspace(this.#o.root);
    if (!config) return { status: 400, body: { error: "invalid workspace" } };
    const targets = selectTargets(this.#o.root, config, { all: true });
    const args = ["test", "--events"];
    const project = typeof body["project"] === "string" && body["project"] !== "" ? body["project"] : undefined;
    if (project) {
      const t = targets.find((x) => x.name === project);
      if (!t || !NAME.test(project)) return { status: 400, body: { error: "unknown project", hint: `one of ${targets.map((x) => x.name).join(", ")}` } };
      args.push(`--${t.kind}`, project);
    } else args.push("--all");
    const types = Array.isArray(body["types"]) ? body["types"].filter((x): x is string => typeof x === "string") : ["unit"];
    if (!types.length || types.some((x) => !(CATEGORIES as readonly string[]).includes(x))) return { status: 400, body: { error: `types: ${CATEGORIES.join(", ")}` } };
    args.push("--type", [...new Set(types)].join(","));
    if (body["coverage"] === true) args.push("--coverage");
    if (body["failed"] === true) args.push("--failed");
    if (typeof body["filter"] === "string" && body["filter"] !== "") {
      if (!FILTER.test(body["filter"])) return { status: 400, body: { error: "the filter is a test name or a simple pattern (letters, digits, spaces and . : # * ( ) - / [ ])" } };
      args.push("--filter", body["filter"]);
    }
    const live: LiveRun = { id: null, startedAt: new Date().toISOString(), args: ["pso", ...args.filter((a) => a !== "--events")], projects: [], log: [], logBase: 0, finished: false };
    this.#live = live;
    const child = spawn(process.execPath, [this.#o.cli, ...args], { cwd: this.#o.root, env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    this.#child = child;
    let pending = "";
    const onLine = (raw: string): void => {
      let e: Record<string, unknown>;
      try { e = JSON.parse(raw) as Record<string, unknown>; } catch { this.#log("", raw); return; }
      switch (e["type"]) {
        case "run-started":
          live.id = String(e["id"]);
          live.projects = ((e["projects"] as LiveRun["projects"]) ?? []).map((p) => ({ ...p, status: "queued" }));
          break;
        case "project-started": { const p = live.projects.find((x) => x.project === e["project"] && x.category === e["category"]); if (p) p.status = "running"; break; }
        case "project-finished": { const p = live.projects.find((x) => x.project === e["project"] && x.category === e["category"]); if (p) { p.status = String(e["status"]); p.counts = e["counts"] as Record<string, number>; p.durationMs = Number(e["durationMs"]); } break; }
        case "output": this.#log(String(e["project"] ?? ""), String(e["line"] ?? "")); break;
        case "run-finished": live.status = String(e["status"]); break;
        case "report": live.status = String(e["status"]); live.exitCode = Number(e["exitCode"]); break;
        default: break;
      }
    };
    child.stdout?.on("data", (b: Buffer) => { pending += b.toString("utf8"); const parts = pending.split(/\r?\n/); pending = parts.pop() ?? ""; for (const l of parts) if (l.trim()) onLine(l); if (pending.length > 1_000_000) pending = ""; });
    child.stderr?.on("data", (b: Buffer) => { for (const l of b.toString("utf8").split(/\r?\n/)) if (l.trim()) this.#log("", l); });
    child.on("close", (code) => { if (pending.trim()) onLine(pending); live.finished = true; if (live.exitCode === undefined) live.exitCode = code; if (!live.status) live.status = live.cancelled ? "cancelled" : "error"; this.#child = undefined; });
    child.on("error", (err) => { this.#log("", `could not start pso test: ${err.message}`); live.finished = true; live.status = "error"; this.#child = undefined; });
    return { status: 202, body: { started: true, command: live.args.join(" ") } };
  }

  /** Stops the run: the pso process, the runners it started (process tree) and their containers (named pso-test-<run id>-<project>). */
  cancel(): { status: number; body: unknown } {
    if (!this.#o.enabled) return { status: 403, body: { error: "test runs are disabled" } };
    const live = this.#live, child = this.#child;
    if (!live || live.finished || !child) return { status: 409, body: { error: "no test run in progress" } };
    live.cancelled = true;
    if (child.pid) killTree(child.pid);
    if (live.id) this.#removeContainers(live.id);
    this.#log("", "cancelled from Studio: the runner processes were stopped");
    return { status: 200, body: { cancelled: true, id: live.id } };
  }

  #removeContainers(id: string): void {
    const ls = spawnSync("docker", ["ps", "-aq", "--filter", `name=^pso-test-${id}-`], { encoding: "utf8", windowsHide: true, timeout: 15_000 });
    const ids = (ls.stdout ?? "").split(/\s+/).filter((x) => /^[0-9a-f]{6,64}$/.test(x));
    if (ids.length) spawnSync("docker", ["rm", "-f", ...ids], { stdio: "ignore", windowsHide: true, timeout: 60_000 });
  }

  #log(project: string, line: string): void {
    const l = this.#live; if (!l) return;
    l.log.push({ project, line: scrub(redact(line)).slice(0, 2000) });
    if (l.log.length > MAX_LOG * 2) { const drop = l.log.length - MAX_LOG; l.log.splice(0, drop); l.logBase += drop; } // bounded: the oldest lines go first
  }

  /** Studio is closing: a run it started does not keep running. */
  close(): void { if (this.#child?.pid && this.#live && !this.#live.finished) { this.#live.cancelled = true; killTree(this.#child.pid); if (this.#live.id) this.#removeContainers(this.#live.id); } }
}

export const TESTING_ROOT = (root: string): string => workPath(root, "testing");
