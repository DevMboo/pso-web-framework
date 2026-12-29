import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BackendRuntime } from "@pso/core";
import { CliError } from "../fsx.ts";
import { programInvocation } from "../proc.ts";

/**
 * The language toolchains the backend runtimes need, and where PSO finds them. PSO never installs a language runtime or changes the system:
 * it uses the tool on PATH when its version is supported, otherwise (only when allowed: `--toolchain docker`, PSO_TOOLCHAIN=docker, or
 * `auto`, the default, when the tool is missing) the pinned official toolchain image, with the project mounted. `pso doctor` reports both.
 */

export interface ToolRequirement {
  /** executable on PATH */
  bin: string;
  /** arguments that print the version */
  versionArgs: string[];
  /** extracts "major.minor[.patch]" from the output */
  parse: RegExp;
  /** minimum supported version */
  min: string;
  /** what it is for */
  role: string;
  /** how to install it (never done by PSO) */
  install: string;
}

export interface ToolchainSpec {
  runtime: BackendRuntime;
  tools: ToolRequirement[];
  /** the pinned image that provides every tool of the list (with a build context when PSO builds it) */
  image: { ref: string; build?: string };
  /** named volumes for package caches inside the image */
  caches: Array<{ volume: string; target: string }>;
}

const here = dirname(fileURLToPath(import.meta.url));
const TOOLCHAINS_DIR = resolve(here, "..", "..", "toolchains");

export const TOOLCHAINS: Readonly<Record<Exclude<BackendRuntime, "spring-boot">, ToolchainSpec>> = {
  dotnet: {
    runtime: "dotnet",
    tools: [{ bin: "dotnet", versionArgs: ["--version"], parse: /(\d+\.\d+\.\d+)/, min: "10.0.100", role: ".NET SDK (build, test, EF Core migrations)", install: "https://dotnet.microsoft.com/download/dotnet/10.0" }],
    image: { ref: "mcr.microsoft.com/dotnet/sdk:10.0.404-noble" },
    // the tool resolver cache too: `dotnet tool restore` and the tool (dotnet ef) run in separate containers
    caches: [{ volume: "pso-toolchain-nuget", target: "/root/.nuget/packages" }, { volume: "pso-toolchain-dotnet-tools", target: "/root/.dotnet/toolResolverCache" }],
  },
  laravel: {
    runtime: "laravel",
    tools: [
      { bin: "php", versionArgs: ["-r", "echo PHP_VERSION;"], parse: /(\d+\.\d+\.\d+)/, min: "8.3.0", role: "PHP (artisan, tests)", install: "https://www.php.net/downloads (with pdo_pgsql, mbstring, curl)" },
      { bin: "composer", versionArgs: ["--version", "--no-ansi"], parse: /(\d+\.\d+\.\d+)/, min: "2.7.0", role: "Composer (dependencies)", install: "https://getcomposer.org/download/" },
    ],
    image: { ref: "pso-toolchain-php", build: join(TOOLCHAINS_DIR, "php") },
    caches: [{ volume: "pso-toolchain-composer", target: "/composer" }],
  },
  fastapi: {
    runtime: "fastapi",
    tools: [{ bin: "uv", versionArgs: ["--version"], parse: /(\d+\.\d+\.\d+)/, min: "0.13.0", role: "uv (Python, dependencies, lock file)", install: "https://docs.astral.sh/uv/getting-started/installation/" }],
    image: { ref: "ghcr.io/astral-sh/uv:0.13.10-python3.13-trixie-slim" },
    caches: [{ volume: "pso-toolchain-uv", target: "/root/.cache/uv" }],
  },
  django: {
    runtime: "django",
    tools: [{ bin: "uv", versionArgs: ["--version"], parse: /(\d+\.\d+\.\d+)/, min: "0.13.0", role: "uv (Python, dependencies, lock file)", install: "https://docs.astral.sh/uv/getting-started/installation/" }],
    image: { ref: "ghcr.io/astral-sh/uv:0.13.10-python3.13-trixie-slim" },
    caches: [{ volume: "pso-toolchain-uv", target: "/root/.cache/uv" }],
  },
  rust: {
    runtime: "rust",
    tools: [{ bin: "cargo", versionArgs: ["--version"], parse: /(\d+\.\d+\.\d+)/, min: "1.100.0", role: "Rust and Cargo (build, tests, dependencies; rustup installs the pinned version)", install: "https://rustup.rs" }],
    image: { ref: "pso-toolchain-rust", build: join(TOOLCHAINS_DIR, "rust") },
    caches: [{ volume: "pso-toolchain-cargo", target: "/cargo/registry" }],
  },
  nestjs: {
    runtime: "nestjs",
    tools: [
      { bin: "node", versionArgs: ["--version"], parse: /(\d+\.\d+\.\d+)/, min: "24.0.0", role: "Node.js (build, tests, the service)", install: "https://nodejs.org/en/download" },
      { bin: "npm", versionArgs: ["--version"], parse: /(\d+\.\d+\.\d+)/, min: "11.0.0", role: "npm (dependencies, lock file; it comes with Node.js)", install: "https://nodejs.org/en/download" },
    ],
    image: { ref: "node:24.18.0-trixie-slim" },
    caches: [{ volume: "pso-toolchain-npm", target: "/root/.npm" }],
  },
};

const newer = (a: string, b: string): boolean => {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) { if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0); }
  return true;
};

export interface ToolStatus { bin: string; role: string; found: string | null; ok: boolean; min: string; install: string }

export function probeTool(t: ToolRequirement): ToolStatus {
  const inv = programInvocation(t.bin, t.versionArgs);
  const r = spawnSync(inv.command, inv.args, { encoding: "utf8", windowsHide: true, timeout: 20_000 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const v = r.status === 0 ? t.parse.exec(out)?.[1] ?? null : null;
  return { bin: t.bin, role: t.role, found: v, ok: v !== null && newer(v, t.min), min: t.min, install: t.install };
}

export const dockerAvailable = (): boolean => spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8", windowsHide: true, timeout: 20_000 }).status === 0;

export type ToolchainMode = "auto" | "native" | "docker";

export interface Toolchain { runtime: BackendRuntime; mode: "native" | "docker"; image?: string; statuses: ToolStatus[] }

/** Decides where the tools of `runtime` come from; fails before anything runs when neither is usable. */
export function resolveToolchain(runtime: Exclude<BackendRuntime, "spring-boot">, requested: ToolchainMode = (process.env["PSO_TOOLCHAIN"] as ToolchainMode | undefined) ?? "auto"): Toolchain {
  const spec = TOOLCHAINS[runtime];
  const statuses = requested === "docker" ? [] : spec.tools.map(probeTool);
  if (requested !== "docker" && statuses.every((s) => s.ok)) return { runtime, mode: "native", statuses };
  if (requested === "native") {
    const bad = statuses.filter((s) => !s.ok);
    throw new CliError(`${runtime}: ${bad.map((s) => `${s.bin} ${s.found ? `${s.found} is older than ${s.min}` : "is not installed"}`).join("; ")}`, `Install it (${bad.map((s) => s.install).join("; ")}), or use the PSO toolchain image: --toolchain docker`);
  }
  if (!dockerAvailable()) {
    const bad = statuses.filter((s) => !s.ok);
    throw new CliError(`${runtime}: ${bad.map((s) => `${s.bin} is ${s.found ? `${s.found} (needs ${s.min})` : "not installed"}`).join("; ")} and Docker is not available for the PSO toolchain image`,
      `Install ${bad.map((s) => `${s.bin} (${s.install})`).join(" and ")}, or start Docker. PSO does not install language runtimes`);
  }
  return { runtime, mode: "docker", image: ensureToolchainImage(spec), statuses };
}

/** The toolchain image; one PSO builds itself (PHP: Composer + the extensions Laravel services need) is tagged by its context hash. */
export function ensureToolchainImage(spec: ToolchainSpec): string {
  if (!spec.image.build) return spec.image.ref;
  const df = join(spec.image.build, "Dockerfile");
  if (!existsSync(df)) throw new CliError(`The ${spec.runtime} toolchain definition is missing (${df})`, "Reinstall PSO (pso update repair)");
  const tag = `${spec.image.ref}:${createHash("sha256").update(readFileSync(df)).digest("hex").slice(0, 16)}`;
  if (spawnSync("docker", ["image", "inspect", tag], { stdio: "ignore", windowsHide: true }).status !== 0) {
    const b = spawnSync("docker", ["build", "-q", "-t", tag, spec.image.build], { encoding: "utf8", windowsHide: true, timeout: 1_800_000 });
    if (b.status !== 0) throw new CliError(`Building the ${spec.runtime} toolchain image failed`, (b.stderr || b.stdout).split("\n").slice(-6).join("\n"));
  }
  return tag;
}

export interface RunOptions { env?: Record<string, string>; inherit?: boolean; timeoutMs?: number; ports?: number[]; /** container name (toolchain image), so a cancelled run can be removed */ name?: string; /** the most output kept from the tool (default 1 MiB) */ maxBuffer?: number }

export function dockerRunArgs(tc: Toolchain, projectDir: string, argv: string[], o: RunOptions): string[] {
  const spec = TOOLCHAINS[tc.runtime as Exclude<BackendRuntime, "spring-boot">];
  const user = process.platform === "linux" && typeof process.getuid === "function" ? ["--user", `${process.getuid()}:${process.getgid?.() ?? process.getuid()}`] : [];
  return ["run", "--rm", ...(o.name ? ["--name", o.name] : []), ...(o.inherit ? ["-i"] : []), ...user, "--mount", `type=bind,src=${resolve(projectDir)},dst=/work`, "-w", "/work",
    ...spec.caches.flatMap((c) => ["--mount", `type=volume,src=${c.volume},dst=${c.target}`]),
    ...Object.entries(o.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]), ...(o.ports ?? []).flatMap((p) => ["-p", `127.0.0.1:${p}:${p}`]),
    "--add-host", "host.docker.internal:host-gateway", tc.image!, ...argv];
}

/** Runs a tool of the runtime in the project (natively or in the toolchain image) and returns its output. */
export function runTool(tc: Toolchain, projectDir: string, argv: string[], o: RunOptions = {}): SpawnSyncReturns<string> {
  if (tc.mode === "native") {
    const inv = programInvocation(argv[0]!, argv.slice(1));
    return spawnSync(inv.command, inv.args, { cwd: projectDir, encoding: "utf8", windowsHide: true, timeout: o.timeoutMs ?? 1_800_000, env: { ...process.env, ...(o.env ?? {}) }, stdio: o.inherit ? "inherit" : "pipe", ...(o.maxBuffer ? { maxBuffer: o.maxBuffer } : {}) });
  }
  return spawnSync("docker", dockerRunArgs(tc, projectDir, argv, o), { encoding: "utf8", windowsHide: true, timeout: o.timeoutMs ?? 1_800_000, stdio: o.inherit ? "inherit" : "pipe", ...(o.maxBuffer ? { maxBuffer: o.maxBuffer } : {}) });
}

/** A long-running tool (a development server): streamed, stopped with the returned function. */
export function startTool(tc: Toolchain, projectDir: string, argv: string[], o: RunOptions & { onLine?: (l: string) => void } = {}) {
  const cmd = tc.mode === "native" ? programInvocation(argv[0]!, argv.slice(1)) : { command: "docker", args: dockerRunArgs(tc, projectDir, argv, o) };
  const child = spawn(cmd.command, cmd.args, { cwd: projectDir, windowsHide: true, env: { ...process.env, ...(o.env ?? {}) }, stdio: ["ignore", "pipe", "pipe"] });
  for (const s of [child.stdout, child.stderr]) s?.on("data", (b: Buffer) => { for (const l of b.toString().split(/\r?\n/)) if (l) o.onLine?.(l); });
  return { child, stop: () => { if (process.platform === "win32" && child.pid) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }); else child.kill("SIGTERM"); } };
}
