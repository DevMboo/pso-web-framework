import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ctx } from "../commands.ts";
import { CliError } from "../fsx.ts";
import { str } from "../args.ts";
import { npmInvocation } from "../proc.ts";
import { inspectNodeVendor, vendorFramework, VENDOR_DIR, VENDOR_MANIFEST } from "../vendor.ts";
import { installSteps, integrationOf, type NativeRuntime, type RuntimeIntegration } from "./integrations.ts";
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
const lockFile: Record<NativeRuntime, string> = { dotnet: "src", laravel: "composer.lock", fastapi: "uv.lock", django: "uv.lock", rust: "Cargo.lock", nestjs: "package-lock.json" };

const tail = (r: { stdout?: string | null; stderr?: string | null }, n = 12): string => `${r.stdout ?? ""}${r.stderr ?? ""}`.split(/\r?\n/).filter(Boolean).slice(-n).join("\n");

/** Runs the integration's command list in the project; the first failure stops it with the tool's own last lines. */
export function runSteps(tc: Toolchain, dir: string, steps: string[][], label: string, env: Record<string, string> = {}): void {
  for (const argv of steps) {
    const r = runTool(tc, dir, argv, { env });
    if (r.error) throw new CliError(`${label}: ${argv[0]} could not be started (${r.error.message})`);
    if (r.status !== 0) throw new CliError(`${label}: \`${argv.join(" ")}\` failed${tc.mode === "docker" ? ` (in ${tc.image})` : ""}`, tail(r));
  }
}

/** Where a project of this runtime keeps the PSO packages, relative to it. */
export const kitDirOf = (integ: RuntimeIntegration): string => (integ.ecosystem === "npm" ? VENDOR_DIR : `.pso/vendor/${integ.ecosystem}`);

/**
 * package-lock.json pins the bytes of each PSO package, and npm ci refuses other bytes. After the packages were packed again, their
 * entries get the new hashes and every third-party pin stays; a lock that does not know one of the files is removed, to be resolved again.
 */
export function repinNpmLock(dir: string, files: readonly string[]): void {
  const path = join(dir, "package-lock.json");
  if (!existsSync(path)) return;
  const text = readFileSync(path, "utf8"), lock = JSON.parse(text) as { packages?: Record<string, { resolved?: string; integrity?: string }> };
  for (const file of files) {
    const entry = Object.values(lock.packages ?? {}).find((e) => e.resolved === `file:${file}`);
    if (!entry) { rmSync(path); return; }
    entry.integrity = `sha512-${createHash("sha512").update(readFileSync(join(dir, ...file.split("/")))).digest("base64")}`;
  }
  const next = `${JSON.stringify(lock, null, 2)}\n`;
  if (next !== text) writeFileSync(path, next);
}

/** Puts the PSO packages into the project (or leaves them, when they are current). Returns how many files there are. */
export function vendorPso(dir: string, integ: RuntimeIntegration): number {
  // the npm packages are the framework's own, packed as for an orchestrator (vendor/pso, committed with the project)
  if (integ.ecosystem !== "npm") return vendorKit(dir, integ.ecosystem).files.length;
  const has = inspectNodeVendor(dir);
  if (has.state !== "current") {
    const packages = vendorFramework(dir).packages;
    repinNpmLock(dir, packages.map((p) => p.file));
    return packages.length;
  }
  return Object.keys((JSON.parse(readFileSync(join(dir, ...VENDOR_DIR.split("/"), VENDOR_MANIFEST), "utf8")) as { files: Record<string, string> }).files).length;
}

/**
 * After the files of a new service are written: the PSO development kit of its ecosystem goes to .pso/vendor/<ecosystem>, and the lock
 * file is resolved with the ecosystem's own tool (natively, or in the toolchain image). A missing toolchain is not an error here (the
 * project is complete); the lock is then written by the first `pso build` / `pso test`.
 */
export function prepareNativeService(ctx: Ctx, dir: string, runtime: NativeRuntime): string[] {
  const integ = integrationOf(runtime);
  const notes: string[] = [];
  const files = vendorPso(dir, integ);
  notes.push(`PSO development kit ${files} ${integ.ecosystem === "cargo" ? "source file(s)" : "package(s)"} -> ${dir.split(/[\\/]/).slice(-2).join("/")}/${kitDirOf(integ)}`);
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
  vendorPso(dir, integ);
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
  runSteps(tc, dir, installSteps(integ, dir), `installing the dependencies of ${s.name}`);
  const argv = integ.dev(s.port, dir);
  if (tc.mode === "native") {
    if (argv[0] !== "npm") return { argv, tc };
    const npm = npmInvocation("npm", argv.slice(1)); // on Windows npm is a batch wrapper, which cannot be spawned directly
    return { argv: [npm.command, ...npm.args], tc };
  }
  const pass: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && DEV_PASS.test(k)) pass[k] = v.replace(/\b(localhost|127\.0\.0\.1)\b/g, "host.docker.internal");
  pass["HOST"] = "0.0.0.0";
  return { argv: ["docker", ...dockerRunArgs(tc, dir, argv, { env: pass, ports: [s.port] })], tc };
}
