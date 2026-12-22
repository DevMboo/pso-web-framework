// Builds the PSO development kits of the non-Node runtimes (sources in dependency/dotnet, dependency/php, dependency/python, dependency/rust) into dependency/ (organized by runtime; shipped with the CLI as
// @pso/cli/dependency/ by the prepack step and the distribution configuration):
//   dotnet/nuget/    Pso.AspNetCore, Pso.EntityFrameworkCore, Pso.Dispatch.{Redis,RabbitMQ,Kafka}, Pso.Testing  (.nupkg, dotnet pack)
//   php/composer/    pso-laravel-<version>.zip, pso-testing-<version>.zip                 (a Composer "artifact" repository)
//   python/wheels/   pso_sdk, pso_fastapi, pso_django, pso_testing wheels                 (pip wheel)
//   rust/cargo/      the PSO crates as source (a Cargo workspace: Cargo.toml + crates/<crate>/{Cargo.toml,src}); a Rust service names
//                    them as path dependencies under .pso/vendor/cargo (crates.io publication comes later)
// and kit.json (version, the directory of each ecosystem, SHA-256 of every file; keys are <ecosystem>/<file>). The CLI copies the packages a service needs into <service>/.pso/vendor/<ecosystem>/.
//
//   node support/scripts/build-sdks.mjs [--only nuget,composer,python,cargo] [--out <dir>]
// The .NET and PHP builds run in pinned toolchain containers (no SDK is installed on the machine); Python uses the local interpreter.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const VERSION = JSON.parse(readFileSync(join(ROOT, "packages/cli/package.json"), "utf8")).psoSdkVersion ?? "0.3.0";
const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const only = new Set((arg("only") ?? "nuget,composer,python,cargo").split(","));
const OUT = resolve(arg("out") ?? join(ROOT, "dependency"));
const ROOTS = { nuget: "dotnet/nuget", composer: "php/composer", python: "python/wheels", cargo: "rust/cargo" };
/** The crates a Rust service may depend on (pso-test-pki only serves the framework's own tests). */
const CARGO_CRATES = ["pso", "pso-amqp", "pso-client", "pso-core", "pso-data", "pso-dispatch", "pso-http", "pso-json", "pso-kafka", "pso-macros", "pso-otel", "pso-redis", "pso-security", "pso-testing"];
const DIR = Object.fromEntries(Object.entries(ROOTS).map(([eco, rel]) => [eco, join(OUT, ...rel.split("/"))]));
const DOTNET_IMAGE = "mcr.microsoft.com/dotnet/sdk:10.0.404-noble";
const PHP_IMAGE = "pso-toolchain-php:8.4";

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { stdio: "inherit", windowsHide: true, ...opts, env: { ...process.env, MSYS_NO_PATHCONV: "1", ...(opts.env ?? {}) } });
  if (r.status !== 0) { console.error(`failed: ${cmd} ${args.join(" ")}`); process.exit(1); }
};
const hostPath = (p) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);
const sha256 = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");

for (const eco of only) { rmSync(DIR[eco], { recursive: true, force: true }); mkdirSync(DIR[eco], { recursive: true }); }

if (only.has("nuget")) {
  run("docker", ["run", "--rm", "-v", `${hostPath(join(ROOT, "dependency", "dotnet"))}:/src`, "-v", `${hostPath(DIR.nuget)}:/out`, "-v", "pso-nuget-cache:/root/.nuget/packages", "-w", "/src",
    DOTNET_IMAGE, "dotnet", "pack", "Pso.slnx", "-c", "Release", "-o", "/out", "-p:ContinuousIntegrationBuild=true", "-nologo", "-v", "q"]);
  for (const f of readdirSync(DIR.nuget)) if (!f.endsWith(".nupkg") || f.startsWith("Pso.Tests")) rmSync(join(DIR.nuget, f), { force: true });
}

if (only.has("composer")) {
  // an artifact repository holds ZIPs with composer.json (with its version) at the root; the package's own vendor/ and tests never ship
  for (const pkg of ["pso-laravel", "pso-testing"]) {
    const stage = join(OUT, `.stage-${pkg}`);
    rmSync(stage, { recursive: true, force: true });
    const src = join(ROOT, "dependency", "php", pkg);
    for (const n of ["composer.json", "src", "config", "database", "README.md"]) if (existsSync(join(src, n))) cpSync(join(src, n), join(stage, n), { recursive: true });
    // what only the framework's own development needs (a path repository to its sibling package, its test dependencies) is not shipped
    const meta = JSON.parse(readFileSync(join(stage, "composer.json"), "utf8"));
    delete meta.repositories; delete meta["require-dev"]; delete meta["autoload-dev"];
    writeFileSync(join(stage, "composer.json"), `${JSON.stringify(meta, null, 4)}\n`);
    run("docker", ["run", "--rm", "-v", `${hostPath(stage)}:/stage`, "-v", `${hostPath(DIR.composer)}:/out`, "-w", "/stage", PHP_IMAGE, "sh", "-c",
      `apt-get -qq update >/dev/null 2>&1; command -v zip >/dev/null || (apt-get install -y -qq zip >/dev/null 2>&1); find . -exec touch -d '2026-01-01 00:00:00' {} + && zip -X -q -r /out/${pkg}-${VERSION}.zip . && chmod 644 /out/*.zip`]);
    rmSync(stage, { recursive: true, force: true });
  }
}

if (only.has("python")) {
  const py = process.platform === "win32" ? "python" : "python3";
  for (const p of ["pso-sdk", "pso-fastapi", "pso-django", "pso-testing"]) run(py, ["-m", "pip", "wheel", "--no-deps", "--disable-pip-version-check", "-q", "-w", DIR.python, join(ROOT, "dependency", "python", p)]);
}

if (only.has("cargo")) {
  // source, not binaries: the service compiles the crates with its own toolchain. The workspace manifest travels too (the crates inherit
  // version, edition and lints from it), restricted to the shipped crates; tests, examples and dev-dependencies stay in the framework.
  const src = join(ROOT, "dependency", "rust");
  const workspace = readFileSync(join(src, "Cargo.toml"), "utf8").replace(/\r\n/g, "\n");
  if (!/^members = \["crates\/\*"\]$/m.test(workspace)) { console.error("dependency/rust/Cargo.toml: expected members = [\"crates/*\"]"); process.exit(1); }
  writeFileSync(join(DIR.cargo, "Cargo.toml"), workspace.replace(/^members = \["crates\/\*"\]$/m, `members = [${CARGO_CRATES.map((c) => `"crates/${c}"`).join(", ")}]`));
  for (const crate of CARGO_CRATES) {
    const from = join(src, "crates", crate);
    const to = join(DIR.cargo, "crates", crate);
    cpSync(join(from, "src"), join(to, "src"), { recursive: true });
    const manifest = readFileSync(join(from, "Cargo.toml"), "utf8").replace(/\r\n/g, "\n");
    writeFileSync(join(to, "Cargo.toml"), manifest.replace(/\n\[dev-dependencies\]\n(?:(?!\[)[^\n]*\n)*/g, "\n"));
  }
}

// the kit manifest covers every ecosystem present (one rebuilt with --only keeps the others); keys are <ecosystem>/<path with />
const files = {};
const walk = (dir, base = "") => readdirSync(dir).sort().flatMap((n) => { const p = join(dir, n); const rel = base ? `${base}/${n}` : n; return statSync(p).isDirectory() ? walk(p, rel) : [[rel, p]]; });
for (const [eco, dir] of Object.entries(DIR)) if (existsSync(dir)) for (const [rel, p] of walk(dir)) files[`${eco}/${rel}`] = sha256(p);
const manifest = { version: VERSION, roots: ROOTS, files };
writeFileSync(join(OUT, "kit.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`PSO development kits ${VERSION} -> ${relative(ROOT, OUT) || "."}`);
for (const [f, h] of Object.entries(manifest.files)) console.log(`  ${f}  ${h.slice(0, 12)}`);
