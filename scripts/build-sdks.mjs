// Builds the PSO development kits of the non-Node runtimes into packages/cli/sdk/<version>/ (shipped with the CLI):
//   nuget/     Pso.AspNetCore, Pso.EntityFrameworkCore, Pso.Dispatch.{Redis,RabbitMQ,Kafka}  (.nupkg, dotnet pack)
//   composer/  pso-laravel-<version>.zip                                                    (a Composer "artifact" repository)
//   python/    pso_sdk, pso_fastapi, pso_django wheels                                       (pip wheel)
// and manifest.json (SHA-256 of every file). The CLI copies the packages a service needs into <service>/.pso/vendor/<ecosystem>/.
//
//   node scripts/build-sdks.mjs [--only nuget,composer,python] [--out <dir>]
// The .NET and PHP builds run in pinned toolchain containers (no SDK is installed on the machine); Python uses the local interpreter.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = JSON.parse(readFileSync(join(ROOT, "packages/cli/package.json"), "utf8")).psoSdkVersion ?? "0.3.0";
const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const only = new Set((arg("only") ?? "nuget,composer,python").split(","));
const OUT = resolve(arg("out") ?? join(ROOT, "packages/cli/sdk", VERSION));
const DOTNET_IMAGE = "mcr.microsoft.com/dotnet/sdk:10.0.404-noble";
const PHP_IMAGE = "pso-toolchain-php:8.4";

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { stdio: "inherit", windowsHide: true, ...opts, env: { ...process.env, MSYS_NO_PATHCONV: "1", ...(opts.env ?? {}) } });
  if (r.status !== 0) { console.error(`failed: ${cmd} ${args.join(" ")}`); process.exit(1); }
};
const hostPath = (p) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);
const sha256 = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");

for (const eco of only) { rmSync(join(OUT, eco), { recursive: true, force: true }); mkdirSync(join(OUT, eco), { recursive: true }); }

if (only.has("nuget")) {
  run("docker", ["run", "--rm", "-v", `${hostPath(join(ROOT, "pso-dotnet"))}:/src`, "-v", `${hostPath(join(OUT, "nuget"))}:/out`, "-v", "pso-nuget-cache:/root/.nuget/packages", "-w", "/src",
    DOTNET_IMAGE, "dotnet", "pack", "Pso.slnx", "-c", "Release", "-o", "/out", "-p:ContinuousIntegrationBuild=true", "-nologo", "-v", "q"]);
  for (const f of readdirSync(join(OUT, "nuget"))) if (!f.endsWith(".nupkg") || f.startsWith("Pso.Tests")) rmSync(join(OUT, "nuget", f), { force: true });
}

if (only.has("composer")) {
  // an artifact repository holds ZIPs with composer.json (with its version) at the root; the package's own vendor/ and tests never ship
  const stage = join(OUT, ".stage-composer");
  rmSync(stage, { recursive: true, force: true });
  const src = join(ROOT, "pso-php/pso-laravel");
  for (const n of ["composer.json", "src", "config", "database", "README.md"]) if (existsSync(join(src, n))) cpSync(join(src, n), join(stage, n), { recursive: true });
  run("docker", ["run", "--rm", "-v", `${hostPath(stage)}:/stage`, "-v", `${hostPath(join(OUT, "composer"))}:/out`, "-w", "/stage", PHP_IMAGE, "sh", "-c",
    `apt-get -qq update >/dev/null 2>&1; command -v zip >/dev/null || (apt-get install -y -qq zip >/dev/null 2>&1); find . -exec touch -d '2026-01-01 00:00:00' {} + && zip -X -q -r /out/pso-laravel-${VERSION}.zip . && chmod 644 /out/*.zip`]);
  rmSync(stage, { recursive: true, force: true });
}

if (only.has("python")) {
  const py = process.platform === "win32" ? "python" : "python3";
  for (const p of ["pso-sdk", "pso-fastapi", "pso-django"]) run(py, ["-m", "pip", "wheel", "--no-deps", "--disable-pip-version-check", "-q", "-w", join(OUT, "python"), join(ROOT, "pso-python", p)]);
}

const files = [];
const walk = (d) => { for (const n of readdirSync(d).sort()) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (n !== "manifest.json") files.push(p); } };
walk(OUT);
const manifest = { version: VERSION, files: Object.fromEntries(files.map((f) => [relative(OUT, f).split("\\").join("/"), sha256(f)])) };
writeFileSync(join(OUT, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`PSO development kits ${VERSION} -> ${relative(ROOT, OUT)}`);
for (const [f, h] of Object.entries(manifest.files)) console.log(`  ${f}  ${h.slice(0, 12)}`);
