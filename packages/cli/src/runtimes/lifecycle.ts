import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Ctx } from "../commands.ts";
import { CliError } from "../fsx.ts";
import { str } from "../args.ts";
import { integrationOf, type NativeRuntime } from "./integrations.ts";
import { vendorKit } from "./sdk.ts";
import { dockerRunArgs, resolveToolchain, runTool, type Toolchain, type ToolchainMode } from "./toolchain.ts";

/** --toolchain native|docker|auto (default auto: the installed tool when it is supported, else the pinned image). */
export function toolchainMode(ctx: Ctx): ToolchainMode {
  const v = str(ctx.flags["toolchain"]) ?? process.env["PSO_TOOLCHAIN"] ?? "auto";
  if (v !== "auto" && v !== "native" && v !== "docker") throw new CliError(`Invalid --toolchain "${v}"`, "Use auto (default), native or docker");
  return v;
}

/** The lock file of each runtime (.NET: one packages.lock.json per project under src/). */
export const lockFileOf = (runtime: NativeRuntime): string => (runtime === "dotnet" ? "packages.lock.json" : lockFile[runtime]);
const lockFile: Record<NativeRuntime, string> = { dotnet: "src", laravel: "composer.lock", fastapi: "uv.lock", django: "uv.lock", rust: "Cargo.lock" };

const tail = (r: { stdout?: string | null; stderr?: string | null }, n = 12): string => `${r.stdout ?? ""}${r.stderr ?? ""}`.split(/\r?\n/).filter(Boolean).slice(-n).join("\n");

/** Runs the integration's command list in the project; the first failure stops it with the tool's own last lines. */
export function runSteps(tc: Toolchain, dir: string, steps: string[][], label: string, env: Record<string, string> = {}): void {
  for (const argv of steps) {
    const r = runTool(tc, dir, argv, { env });
    if (r.error) throw new CliError(`${label}: ${argv[0]} could not be started (${r.error.message})`);
    if (r.status !== 0) throw new CliError(`${label}: \`${argv.join(" ")}\` failed${tc.mode === "docker" ? ` (in ${tc.image})` : ""}`, tail(r));
  }
}

/**
 * After the files of a new service are written: the PSO development kit of its ecosystem goes to .pso/vendor/<ecosystem>, and the lock
 * file is resolved with the ecosystem's own tool (natively, or in the toolchain image). A missing toolchain is not an error here (the
 * project is complete); the lock is then written by the first `pso build` / `pso test`.
 */
export function prepareNativeService(ctx: Ctx, dir: string, runtime: NativeRuntime): string[] {
  const integ = integrationOf(runtime);
  const notes: string[] = [];
  const v = vendorKit(dir, integ.ecosystem);
  notes.push(`PSO development kit ${v.files.length} ${integ.ecosystem === "cargo" ? "source file(s)" : "package(s)"} -> ${dir.split(/[\\/]/).slice(-2).join("/")}/.pso/vendor/${integ.ecosystem}`);
  if (ctx.flags["no-lock"] === true) return notes;
  let tc: Toolchain;
  try { tc = resolveToolchain(runtime, toolchainMode(ctx)); }
  catch (e) { notes.push(`note: ${(e as Error).message.split("\n")[0]}; the lock file is written by the first \`pso build --service <name>\``); return notes; }
  try {
    runSteps(tc, dir, integ.lock, `locking the dependencies of ${integ.label}`);
    notes.push(`locked the dependencies (${tc.mode === "native" ? "installed tools" : `toolchain image ${tc.image}`})`);
  } catch (e) {
    notes.push(`warning: the dependencies could not be locked yet: ${(e as CliError).message}${(e as CliError).hint ? `\n${(e as CliError).hint}` : ""}`);
  }
  return notes;
}

/** Makes sure the project can build: the kit is vendored and the lock file exists (written now if it is missing). */
export function ensurePrepared(ctx: Ctx, dir: string, runtime: NativeRuntime): Toolchain {
  const integ = integrationOf(runtime);
  vendorKit(dir, integ.ecosystem);
  const tc = resolveToolchain(runtime, toolchainMode(ctx));
  const lock = lockFile[runtime];
  if (runtime !== "dotnet" && !existsSync(join(dir, lock))) runSteps(tc, dir, integ.lock, `locking the dependencies of ${integ.label}`);
  return tc;
}

/** The PSO variables (and the ones the frameworks read) a development container receives; the rest of the host environment stays out. */
const DEV_PASS = /^(PSO_|PORT$|DB_|REDIS_URL$|RABBITMQ_URL$|KAFKA_BROKERS$|ASPNETCORE_|DOTNET_|APP_|LOG_|DJANGO_)/;

/**
 * The command that runs a native service in development (`pso dev`): the framework's own development server with reload. With the
 * toolchain image the project is mounted, the port is published on 127.0.0.1 only, and addresses of the developer's machine
 * (localhost / 127.0.0.1) are rewritten to the host gateway so the service still reaches the local database, broker and IdP.
 */
export function nativeDevCommand(s: { name: string; port: number; runtime: string }, dir: string, env: NodeJS.ProcessEnv, mode: ToolchainMode): { argv: string[]; tc: Toolchain } {
  const runtime = s.runtime as NativeRuntime;
  const integ = integrationOf(runtime);
  const tc = ensurePrepared({ flags: { toolchain: mode }, positionals: [], cwd: dir, print: () => undefined } as unknown as Ctx, dir, runtime);
  runSteps(tc, dir, integ.install, `installing the dependencies of ${s.name}`);
  const argv = integ.dev(s.port, dir);
  if (tc.mode === "native") return { argv, tc };
  const pass: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && DEV_PASS.test(k)) pass[k] = v.replace(/\b(localhost|127\.0\.0\.1)\b/g, "host.docker.internal");
  pass["HOST"] = "0.0.0.0";
  return { argv: ["docker", ...dockerRunArgs(tc, dir, argv, { env: pass, ports: [s.port] })], tc };
}
