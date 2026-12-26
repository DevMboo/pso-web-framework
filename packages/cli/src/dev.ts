import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { RUNTIMES } from "@pso/core";
import { isNativeRuntime } from "./runtimes/integrations.ts";
import { nativeDispatchEnv } from "./runtimes/dispatch-native.ts";
import { nativeDevCommand } from "./runtimes/lifecycle.ts";
import type { ToolchainMode } from "./runtimes/toolchain.ts";
import { createServer } from "node:net";
import { createServer as createHttpServer, type Server } from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LifecycleManager, WORKSPACE_FILE, orchestratorIsolation, type ServiceDecl, type WorkspaceConfig, type State } from "@pso/core";
import { formatLine, type LogConfig } from "@pso/http";
import { CliError } from "./fsx.ts";
import { DEV_DB_PROFILE_ID, planDevDatabase, stopDevDatabase } from "./spring-dev-db.ts";
import { npmInvocation } from "./proc.ts";
import { DECLARED_BY_WORKSPACE, describeSources, effectiveProjectEnv } from "./project-env.ts";
import { devIdentityVariables, ensureDevIdentity, ensureWorkDir, mergeProcessEnvironment, processEnvironment, workPath, type DevIdentity } from "@pso/infra";

/**
 * Colour for the `pso dev` terminal. The services' output is piped (so it can be mirrored into .infra/work/logs), which makes every child believe it is
 * not on a terminal and print plain text. `pso dev` therefore asks them for colour when ITS OWN stdout is a terminal, and colours the orchestrator's
 * JSON lines itself; the log files always keep clean, structured text (no escape codes, JSON preserved).
 * Opt out with NO_COLOR or PSO_LOG_COLOR=never; FORCE_COLOR / PSO_LOG_COLOR=always force it when output is redirected.
 */
export function devColor(env: NodeJS.ProcessEnv = process.env, tty: boolean = process.stdout.isTTY === true): boolean {
  const mode = (env["PSO_LOG_COLOR"] ?? "auto").toLowerCase();
  if (mode === "never") return false;
  if (mode === "always") return true;
  if (env["NO_COLOR"] !== undefined && env["NO_COLOR"] !== "") return false;
  if (env["FORCE_COLOR"] !== undefined && env["FORCE_COLOR"] !== "") return env["FORCE_COLOR"] !== "0" && env["FORCE_COLOR"] !== "false";
  return tty && env["CI"] === undefined && env["TERM"] !== "dumb";
}
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
export const stripAnsi = (text: string): string => text.replace(ANSI, "");
const SERVICE_COLORS = ["36", "35", "34", "96", "95", "94"]; // cyan, magenta, blue and their bright variants: distinct from the level colours (green/yellow/red)
const PRETTY_COLOR: LogConfig = { level: "trace", format: "pretty", color: true, stack: false };
/** Formats one line of a service for the terminal: structured orchestrator lines become pretty and coloured, everything else is kept as is. */
export function terminalLine(name: string, index: number, line: string, color: boolean): string {
  if (!color) return `[${name}] ${line}`;
  const prefix = `\u001b[${SERVICE_COLORS[index % SERVICE_COLORS.length]}m[${name}]\u001b[0m`;
  const text = line.trimStart();
  if (text.startsWith("{")) {
    try {
      const o = JSON.parse(text) as Record<string, unknown>;
      if (typeof o["level"] === "string" && typeof o["msg"] === "string") {
        const { ts, level, msg, ...ctx } = o;
        return `${prefix} ${formatLine(PRETTY_COLOR, (level as "info"), msg as string, ctx, typeof ts === "string" ? new Date(ts) : new Date())}`;
      }
    } catch { /* not a structured line */ }
  }
  return `${prefix} ${line}`;
}

export interface RegistryEntry {
  name: string;
  runtime: string;
  role: string;
  url: string;
  health: string;
  port: number;
  pid: number | null;
  /** lifecycle state of the process (DISCOVERED..STOPPED, FAILED) */
  state: State;
  /** result of the last health probe */
  status: "UP" | "DOWN" | "UNKNOWN";
  lastCheck: string | null;
  error?: string;
}

export interface DevOptions {
  root: string;
  config: WorkspaceConfig;
  only?: string[];
  readyTimeoutMs?: number;
  healthIntervalMs?: number;
  install?: boolean;
  /** where the tools of ASP.NET Core / Laravel / FastAPI / Django services come from (auto, native, docker) */
  toolchain?: string;
  log?: (line: string) => void;
  /** the external environment (default: process.env); a test passes its own */
  env?: NodeJS.ProcessEnv;
  /**
   * 0.2.0: the workspace has pso.infra.json. Each service also receives the environment the infrastructure engine prepared for it
   * (`.infra/env/<env>/<service>.env`: identity provider, databases of the dependencies stack), below everything else; `secret://`
   * references are resolved now, into the child's environment only. "" means the contract's default environment.
   */
  infraEnv?: string;
  /**
   * 0.3.2 (level 0): a workspace without pso.infra.json gets a development identity. PSO creates its signing key on first use, this
   * session serves the public key set on loopback, and every service receives PSO_JWT_ISSUER / AUDIENCE / JWKS_URI unless it configures
   * its own key source. Tokens: `pso dev:token`. Never used with an infrastructure contract (its identity provider is the one declared).
   */
  devIdentity?: boolean;
}

/** Serves the development key set on 127.0.0.1 (an ephemeral port) for the services of one `pso dev` session. Only GET of the key set. */
export function serveDevJwks(jwks: string): Promise<{ server: Server; uri: string }> {
  return new Promise((resolve, reject) => {
    const server = createHttpServer((req, res) => {
      if (req.method === "GET" && (req.url === "/.well-known/jwks.json" || req.url?.startsWith("/.well-known/jwks.json?"))) {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); res.end(jwks); return;
      }
      res.writeHead(404, { "content-type": "text/plain" }); res.end("not found");
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const a = server.address();
      if (!a || typeof a === "string") { server.close(); reject(new Error("the development key server has no port")); return; }
      server.unref();
      resolve({ server, uri: `http://127.0.0.1:${a.port}/.well-known/jwks.json` });
    });
  });
}

/**
 * The environment one service is started with: its own files (see project-env.ts) under the environment `pso dev` runs in, plus
 * what the workspace declares for it. A variable written for one service never reaches another one.
 */
export function devEnvironment(root: string, s: ServiceDecl, base: NodeJS.ProcessEnv, color: boolean): { env: NodeJS.ProcessEnv; notes: string[] } {
  const e = effectiveProjectEnv(root, s, base);
  const notes: string[] = [];
  if (e.sources.length) notes.push(`environment: ${describeSources(e)}`);
  if (e.overriddenByEnvironment.length) notes.push(`${e.overriddenByEnvironment.join(", ")} ${e.overriddenByEnvironment.length > 1 ? "come" : "comes"} from the environment of \`pso dev\`, which takes precedence over the service's files`);
  if (e.ignoredDeclared.length) notes.push(`${e.ignoredDeclared.join(", ")} in an environment file ${e.ignoredDeclared.length > 1 ? "are" : "is"} ignored: ${e.ignoredDeclared.length > 1 ? "they come" : "it comes"} from pso.workspace.json`);
  // a native service's Dispatch declaration (dispatch/pso.dispatch.json) gives defaults: its own files and the environment still win
  const dispatchDefaults = isNativeRuntime(s.runtime) ? nativeDispatchEnv(join(root, ...s.path.split("/"))) : {};
  const env: NodeJS.ProcessEnv = {
    ...dispatchDefaults,
    ...e.env,
    PORT: String(s.port), HOST: "127.0.0.1", PSO_WORKSPACE: join(root, WORKSPACE_FILE), PSO_SERVICE: s.name,
    // the native kits read their identity and prefix from these (Spring takes them from application.yml): the workspace declares both
    ...(isNativeRuntime(s.runtime) ? { PSO_SERVICE_NAME: s.name, PSO_SERVICE_PREFIX: s.prefix ?? "" } : {}),
    // `pso dev` is a local development session: Spring services get the "local" profile unless the developer chose another one
    ...(s.runtime === "spring-boot" && !e.env["SPRING_PROFILES_ACTIVE"] ? { SPRING_PROFILES_ACTIVE: "local" } : {}),
    ...(color && e.env["PSO_LOG_COLOR"] === undefined ? { PSO_LOG_COLOR: "always" } : {}),
    // development diagnostics: the message and stack of an unexpected error are logged (never in production, whatever this says)
    ...(e.env["PSO_LOG_ERROR_DETAILS"] === undefined && e.environment !== "production" ? { PSO_LOG_ERROR_DETAILS: "true" } : {}),
  };
  return { env, notes };
}

export interface EnvOrigin { name: string; source: string; secret: boolean }
export interface EnvExplanation { service: string; variables: EnvOrigin[]; notApplied: Array<{ names: string[]; from: string; reason: string }>; missingSecrets: string[]; infrastructure?: { env: string; file: string } }

/** Names of the external environment worth listing (configuration of PSO, Spring, databases, Redis); PATH and the like are not. */
const RELEVANT = /^(PSO_|SPRING_|SERVER_|DB_|REDIS|JAVA_TOOL_OPTIONS$|NODE_OPTIONS$|NODE_EXTRA_CA_CERTS$)/;

/**
 * Where every variable a service starts with comes from, exactly as `pso dev` would assemble it, without starting anything and without
 * a single value: the service's files, the environment of `pso dev`, the workspace declaration, the infrastructure environment, and what
 * the infrastructure did NOT apply and why. Secret values are resolved only to be counted as present; they are never returned.
 */
export function explainEnvironment(root: string, s: ServiceDecl, base: NodeJS.ProcessEnv, infraEnv: string | undefined): EnvExplanation {
  const e = effectiveProjectEnv(root, s, base);
  const fileOf = new Map<string, string>();
  for (const src of e.sources) for (const k of src.keys) fileOf.set(k, src.file);
  const started = devEnvironment(root, s, base, false);
  const origin = new Map<string, EnvOrigin>();
  for (const k of Object.keys(started.env)) {
    const declared = (DECLARED_BY_WORKSPACE as readonly string[]).includes(k);
    const fromBase = base[k] !== undefined;
    const file = fileOf.get(k);
    if (declared) origin.set(k, { name: k, source: "pso.workspace.json (set by pso dev)", secret: false });
    else if (fromBase && RELEVANT.test(k)) origin.set(k, { name: k, source: file ? `the environment of pso dev (over ${file})` : "the environment of pso dev", secret: false });
    else if (!fromBase && file) origin.set(k, { name: k, source: file, secret: false });
    else if (!fromBase && !file) origin.set(k, { name: k, source: "pso dev default", secret: false });
  }
  const out: EnvExplanation = { service: s.name, variables: [], notApplied: [], missingSecrets: [] };
  if (infraEnv !== undefined) {
    const pe = processEnvironment(root, s.name, infraEnv || undefined);
    if (pe) {
      out.infrastructure = { env: pe.env, file: pe.file };
      const merged = mergeProcessEnvironment(started.env, pe.vars);
      for (const k of merged.added) origin.set(k, { name: k, source: pe.file, secret: pe.secrets.includes(k) });
      for (const x of merged.skipped) out.notApplied.push({ names: x.names, from: pe.file, reason: x.reason });
      const shadowed = Object.keys(pe.vars).filter((k) => !merged.added.includes(k) && !merged.skipped.some((x) => x.names.includes(k)));
      if (shadowed.length) out.notApplied.push({ names: shadowed.sort(), from: pe.file, reason: "the service's files or the environment of pso dev already set them (they take precedence)" });
      out.missingSecrets = pe.missing;
    }
  }
  out.variables = [...origin.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  return out;
}

export interface DevSession {
  registry(): RegistryEntry[];
  stop(): Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

async function probe(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
    await r.arrayBuffer();
    return r.status === 200;
  } catch {
    return false;
  }
}

/** argv for a service; never goes through a shell. */
export function devCommand(s: ServiceDecl): string[] {
  if (s.dev?.command) return s.dev.command;
  // the orchestrator is compiled (decorators are not executable by Node directly): `npm run dev` = tsc + node dist/main.js
  if (s.runtime === "node") return process.platform === "win32" ? ["cmd.exe", "/d", "/c", "npm", "run", "dev"] : ["npm", "run", "dev"];
  return process.platform === "win32" ? ["cmd.exe", "/d", "/c", ".\\mvnw.cmd", "spring-boot:run"] : ["./mvnw", "spring-boot:run"];
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else { try { process.kill(-child.pid, "SIGTERM"); } catch { /* already gone */ } }
}

export async function startDev(opts: DevOptions): Promise<DevSession> {
  const log = opts.log ?? (() => {});
  const names = new Set(opts.only ?? opts.config.services.map((s) => s.name));
  const services = opts.config.services.filter((s) => names.has(s.name));
  for (const n of names) if (!services.some((s) => s.name === n)) throw new CliError(`Unknown service "${n}"`);

  const entries = new Map<string, RegistryEntry>();
  const procs = new Map<string, ChildProcess>();
  const lc = new LifecycleManager();
  const regFile = workPath(opts.root, "registry.json");
  const timeout = opts.readyTimeoutMs ?? 120_000;

  // level 0: the development identity, served before any service starts (a service fetches the key set at start or on its first request)
  /** The development data folder of each service that runs on its embedded PostgreSQL (level 0), to stop that database with the service. */
  const devDbDirs = new Map<string, string>();
  let identity: { id: DevIdentity; vars: Record<string, string>; server: Server } | undefined;
  if (opts.devIdentity && opts.infraEnv === undefined) {
    const id = ensureDevIdentity(opts.root, opts.config.name);
    const served = await serveDevJwks(id.jwks);
    identity = { id, vars: devIdentityVariables(id, served.uri), server: served.server };
    log(`[pso] development identity: ${id.created ? "signing key created in" : "signing key from"} .infra/identity/dev/ (never committed), public keys at ${served.uri}`);
  }
  const closeIdentity = () => { identity?.server.close(); };

  const persist = () => {
    for (const e of entries.values()) { const st = lc.state(e.name); e.state = st.state; if (st.error) e.error = st.error; }
    ensureWorkDir(opts.root);
    const tmpFile = `${regFile}.${process.pid}.tmp`;
    writeFileSync(tmpFile, JSON.stringify({ workspace: opts.config.name, pid: process.pid, services: [...entries.values()] }, null, 2));
    renameSync(tmpFile, regFile); // atomic: readers never see a half-written file
  };

  for (const s of services) {
    const e: RegistryEntry = { name: s.name, runtime: s.runtime, role: s.role ?? "service", url: `http://127.0.0.1:${s.port}`, health: s.health ?? RUNTIMES[s.runtime].health, port: s.port, pid: null, state: "REGISTERED", status: "UNKNOWN", lastCheck: null };
    entries.set(s.name, e);
    const dir = join(opts.root, ...s.path.split("/"));
    lc.register({
      id: s.name,
      dependsOn: (s.dependsOn ?? []).filter((d) => names.has(d)),
      async init() {
        if (!existsSync(dir)) throw new Error(`path "${s.path}" does not exist`);
        if (!(await portFree(s.port))) throw new Error(`port ${s.port} is already in use (PSO_PORT_IN_USE)`);
        if (s.runtime === "node" && !s.dev && existsSync(join(dir, "package.json")) && !existsSync(join(dir, "node_modules"))) {
          if (!opts.install) throw new Error(`dependencies are not installed: run "npm install" in ${s.path} or pass --install`);
          log(`[${s.name}] npm install`);
          const npm = npmInvocation("npm", ["install", "--no-audit", "--no-fund"]);
          const r = spawnSync(npm.command, npm.args, { cwd: dir, stdio: "ignore" });
          if (r.status !== 0) throw new Error("npm install failed");
        }
      },
      async start() {
        const serviceIndex = [...names].indexOf(s.name);
        const color = devColor();
        // every service gets its own environment: its files, then the environment of this command, then what the workspace declares
        const started = devEnvironment(opts.root, s, opts.env ?? process.env, color);
        for (const n of started.notes) log(`[pso] ${s.name}: ${n}`);
        if (identity) {
          const env = (started.env["PSO_ENV"] ?? "development").toLowerCase();
          if (env === "production" || env === "staging") log(`[pso] ${s.name}: development identity not applied: PSO_ENV is "${env}"`);
          else {
            const merged = mergeProcessEnvironment(started.env, identity.vars);
            if (merged.added.length) log(`[pso] ${s.name}: development identity: ${merged.added.join(", ")}`);
            for (const x of merged.skipped) log(`[pso] ${s.name}: development identity not applied: ${x.reason}`);
          }
        }
        if (opts.infraEnv !== undefined) {
          const pe = processEnvironment(opts.root, s.name, opts.infraEnv || undefined);
          if (pe) {
            // the infrastructure fills what the process does not set, and its identity settings are applied as one group or not at all
            const merged = mergeProcessEnvironment(started.env, pe.vars);
            const resolved = pe.secrets.filter((k) => merged.added.includes(k));
            if (merged.added.length) log(`[pso] ${s.name}: infrastructure environment "${pe.env}" (${pe.file}): ${merged.added.join(", ")}${resolved.length ? ` (secrets resolved for ${resolved.join(", ")}; values not shown)` : ""}`);
            for (const x of merged.skipped) log(`[pso] ${s.name}: not applied from ${pe.file}: ${x.names.join(", ")}: ${x.reason}`);
            if (pe.missing.length) throw new Error(`secret(s) ${pe.missing.join(", ")} are not provisioned for "${pe.env}": run pso infra:apply --env ${pe.env}`);
          }
        }
        // several orchestrators: each additional one has its own names on a Redis they share, unless the application chose them
        for (const [k, v] of Object.entries(orchestratorIsolation(opts.config, s.name))) started.env[k] ??= v;
        // level 0 (0.3.2): a database-backed Spring service that receives no DB_URL runs on its embedded development PostgreSQL
        const plan = identity !== undefined && s.runtime === "spring-boot" && !!s.db && !s.dev?.command ? planDevDatabase(dir, started.env) : undefined;
        if (plan?.use) {
          const dbDir = ensureWorkDir(opts.root, "db", s.name);
          Object.assign(started.env, { SPRING_PROFILES_ACTIVE: plan.profiles, PSO_DEV_DB_DIR: dbDir });
          devDbDirs.set(s.name, dbDir);
          if (stopDevDatabase(dbDir)) log(`[pso] ${s.name}: stopped the development database left running by an earlier session`);
          log(`[pso] ${s.name}: development database: embedded PostgreSQL, data in .infra/work/db/${s.name}/ (no DB_URL given)`);
        } else if (plan?.note) log(`[pso] ${s.name}: ${plan.note.replace("<service>", s.name)}`);
        // a native service has no embedded database: without PSO_DB_HOST its data endpoints fail, so say so before the first request does
        if (isNativeRuntime(s.runtime) && !!s.db && !s.dev?.command && !started.env["PSO_DB_HOST"]) log(`[pso] ${s.name}: no database configured (PSO_DB_HOST is not set): its data endpoints fail until one is. Start the workspace's PostgreSQL with \`pso dev --with-dependencies\`, or set PSO_DB_HOST, PSO_DB_PORT, PSO_DB_NAME, PSO_DB_USER and PSO_DB_PASSWORD in the service's .env`);
        // ASP.NET Core, Laravel, FastAPI, Django: the framework's development server, natively or in the PSO toolchain image
        const base = isNativeRuntime(s.runtime) && !s.dev?.command ? nativeDevCommand(s, dir, started.env, (opts.toolchain ?? "auto") as ToolchainMode).argv : devCommand(s);
        const [cmd, ...args] = plan?.use ? base.flatMap((a) => (a === "spring-boot:run" ? [`-P${DEV_DB_PROFILE_ID}`, a] : [a])) : base;
        const child = spawn(cmd!, args, { cwd: dir, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], env: started.env });
        procs.set(s.name, child);
        e.pid = child.pid ?? null;
        const logFile = join(ensureWorkDir(opts.root, "logs"), `${s.name}.log`);
        writeFileSync(logFile, ""); // fresh log per session
        const out = (d: Buffer) => d.toString().split(/\r?\n/).filter(Boolean).forEach((l) => { const clean = stripAnsi(l); log(terminalLine(s.name, serviceIndex, l, color)); try { appendFileSync(logFile, clean + "\n"); } catch { /* logging must never crash the supervisor */ } });
        child.stdout!.on("data", out);
        child.stderr!.on("data", out);
        let exited: number | null | undefined;
        child.once("exit", (code) => { exited = code ?? -1; });
        child.once("error", (err) => { exited = -2; log(`[${s.name}] failed to spawn: ${err.message}`); });
        const deadline = Date.now() + timeout;
        const url = `${e.url}${e.health}`;
        while (Date.now() < deadline) {
          if (exited !== undefined) throw new Error(`process exited with code ${exited} before becoming ready`);
          if (await probe(url)) { e.status = "UP"; e.lastCheck = new Date().toISOString(); persist(); return; }
          await sleep(300);
        }
        throw new Error(`not ready after ${timeout} ms (${url})`);
      },
      async stop() {
        const child = procs.get(s.name);
        if (!child) return;
        const done = new Promise<void>((r) => (child.exitCode !== null ? r() : child.once("exit", () => r())));
        killTree(child);
        await Promise.race([done, sleep(10_000)]);
        if (child.exitCode === null && process.platform !== "win32") { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ } }
        const dbDir = devDbDirs.get(s.name);
        if (dbDir) stopDevDatabase(dbDir);
        e.status = "DOWN"; e.pid = null;
      },
    });
  }

  /** Kills every process this session spawned, whatever its lifecycle state (a FAILED service may still be running). */
  const killRemaining = async () => {
    const live = [...procs.entries()].filter(([, c]) => c.exitCode === null && c.signalCode === null);
    for (const [, c] of live) killTree(c);
    await Promise.all(live.map(([, c]) => new Promise<void>((r) => (c.exitCode !== null || c.signalCode !== null ? r() : c.once("exit", () => r())))));
    for (const [n] of live) { const e = entries.get(n)!; e.status = "DOWN"; e.pid = null; }
    for (const [n, dir] of devDbDirs) if (procs.has(n)) stopDevDatabase(dir);
  };

  persist();
  try {
    await lc.start();
  } catch (err) {
    await lc.stop();
    await killRemaining();
    closeIdentity();
    persist();
    throw new CliError((err as Error).message, "See the service log lines above; fix the cause and re-run `pso dev`");
  }
  persist();

  // continuous health monitoring
  const monitor = setInterval(async () => {
    for (const e of entries.values()) {
      if (lc.state(e.name).state !== "READY") continue;
      const ok = await probe(`${e.url}${e.health}`);
      const next = ok ? "UP" : "DOWN";
      if (next !== e.status) log(`[pso] ${e.name} is now ${next}`);
      e.status = next;
      e.lastCheck = new Date().toISOString();
    }
    persist();
  }, opts.healthIntervalMs ?? 5000);
  monitor.unref();

  return {
    registry: () => { persist(); return [...entries.values()].map((e) => ({ ...e })); },
    async stop() {
      clearInterval(monitor);
      await lc.stop();
      await killRemaining();
      closeIdentity();
      persist();
    },
  };
}

export const readRegistry = (root: string): { workspace: string; pid: number; services: RegistryEntry[] } | undefined => {
  try { return JSON.parse(readFileSync(workPath(root, "registry.json"), "utf8")); } catch { return undefined; }
};
