import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CliError } from "../fsx.ts";

/**
 * The PSO development kits of the non-Node runtimes ship with the CLI (packages/cli/sdk/<version>/{nuget,composer,python}, built by
 * scripts/build-sdks.mjs) until they are published to the public registries. A service receives the packages of ITS ecosystem in
 * <service>/.pso/vendor/<ecosystem>/ (ignored by Git: the workspace .gitignore excludes .pso/), and its own package manager configuration
 * names that directory as a source restricted to the PSO packages: nuget.config (packageSourceMapping Pso.*), composer.json (an
 * "artifact" repository for pso/*), pyproject.toml (a uv index for pso-*). Everything else comes from the public registries at the locked
 * versions. The copy is verified against the kit's manifest (SHA-256 of every file) and refreshed when the CLI's kit changes.
 */

/** The version of the development kits this CLI generates projects against (the CLI and the kits are released together). */
export const PSO_SDK_VERSION = "0.3.0";

export type Ecosystem = "nuget" | "composer" | "python";
const here = dirname(fileURLToPath(import.meta.url));

export interface Kit { dir: string; version: string; files: Record<string, string> }

/** Where the kit is: PSO_SDK_DIR (a directory with manifest.json) or the one next to the CLI (src/ and dist/ both sit beside sdk/). */
export function locateKit(env: NodeJS.ProcessEnv = process.env): Kit | undefined {
  const candidates = [env["PSO_SDK_DIR"], join(here, "..", "..", "sdk", PSO_SDK_VERSION)].filter((x): x is string => !!x);
  for (const dir of candidates) {
    const m = join(dir, "manifest.json");
    if (!existsSync(m)) continue;
    const parsed = JSON.parse(readFileSync(m, "utf8")) as { version: string; files: Record<string, string> };
    return { dir, version: parsed.version, files: parsed.files };
  }
  return undefined;
}

const sha256 = (f: string): string => createHash("sha256").update(readFileSync(f)).digest("hex");

export interface VendorResult { ecosystem: Ecosystem; dir: string; files: string[]; refreshed: boolean }

/** The packages of `eco` a project of this runtime needs (all of the ecosystem: a few hundred kilobytes). */
export function vendorKit(projectDir: string, eco: Ecosystem, env: NodeJS.ProcessEnv = process.env): VendorResult {
  const kit = locateKit(env);
  if (!kit) throw new CliError(`The PSO development kit ${PSO_SDK_VERSION} is not available to this CLI`, "Build it with `node scripts/build-sdks.mjs` (framework checkout), or set PSO_SDK_DIR to a directory with its manifest.json");
  if (kit.version !== PSO_SDK_VERSION) throw new CliError(`The PSO development kit at ${kit.dir} is ${kit.version}; this CLI needs ${PSO_SDK_VERSION}`);
  const wanted = Object.entries(kit.files).filter(([rel]) => rel.startsWith(`${eco}/`));
  if (wanted.length === 0) throw new CliError(`The PSO development kit at ${kit.dir} has no ${eco} packages`);
  const dst = join(projectDir, ".pso", "vendor", eco);
  const mark = join(dst, ".pso-kit.json");
  const current = existsSync(mark) ? (JSON.parse(readFileSync(mark, "utf8")) as { version: string; files: Record<string, string> }) : undefined;
  const same = current?.version === kit.version && wanted.every(([rel, h]) => current.files[rel] === h && existsSync(join(dst, rel.slice(eco.length + 1))) && sha256(join(dst, rel.slice(eco.length + 1))) === h);
  if (same) return { ecosystem: eco, dir: dst, files: wanted.map(([r]) => r), refreshed: false };
  rmSync(dst, { recursive: true, force: true });
  mkdirSync(dst, { recursive: true });
  for (const [rel, h] of wanted) {
    const src = join(kit.dir, ...rel.split("/"));
    if (!existsSync(src) || sha256(src) !== h) throw new CliError(`The PSO development kit is damaged: ${rel} does not match its manifest`, "Rebuild it (node scripts/build-sdks.mjs) or reinstall PSO (pso update repair)");
    copyFileSync(src, join(dst, rel.slice(eco.length + 1)));
  }
  writeFileSync(mark, JSON.stringify({ version: kit.version, files: Object.fromEntries(wanted) }, null, 2) + "\n");
  return { ecosystem: eco, dir: dst, files: wanted.map(([r]) => r), refreshed: true };
}

/** What is vendored in a project (for doctor / inspect). */
export function vendoredKit(projectDir: string, eco: Ecosystem): { version: string; files: string[] } | undefined {
  const mark = join(projectDir, ".pso", "vendor", eco, ".pso-kit.json");
  if (!existsSync(mark)) return undefined;
  const m = JSON.parse(readFileSync(mark, "utf8")) as { version: string; files: Record<string, string> };
  return { version: m.version, files: Object.keys(m.files) };
}

export const kitFiles = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((f) => !f.startsWith(".")) : []);
