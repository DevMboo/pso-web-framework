import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BackendRuntime } from "@pso/core";
import type { Vars } from "../templates.ts";
import { pascal } from "../templates.ts";
import type { Ecosystem } from "./sdk.ts";
import { PSO_SDK_VERSION } from "./sdk.ts";
import { nodeVendorSpecs } from "../vendor.ts";

/**
 * What PSO knows about each non-Spring backend runtime: its template, the tools and commands of its ecosystem, its production server and,
 * for the request-per-process frameworks, its Dispatch worker. Spring Boot keeps its own, older code paths (Maven, the layered structure);
 * Node is the orchestrator. Every command dispatches on the runtime registered for the service in pso.workspace.json.
 */
export type NativeRuntime = Exclude<BackendRuntime, "spring-boot">;

export interface CreateInput { name: string; port: number; prefix: string; dbname: string; crud: boolean }

export interface RuntimeIntegration {
  runtime: NativeRuntime;
  label: string;
  ecosystem: Ecosystem;
  template: string;
  vars(i: CreateInput): Vars;
  /** files of the reference CRUD (left out with --template empty) */
  crudFiles(i: CreateInput): (rel: string) => boolean;
  /** resolves and writes the lock file (run once at creation, and by `pso build` when it is missing) */
  lock: string[][];
  /** installs the locked dependencies */
  install: string[][];
  /** true when `install` has nothing to do (absent: it always runs; most ecosystems check that themselves, quickly) */
  installed?(projectDir: string): boolean;
  /** compiles / checks; `pso build` runs it after `install`, so it never repeats an install step */
  build: string[][];
  test: string[][];
  /** the development server (with reload), on `port` */
  dev(port: number, projectDir: string): string[];
  /** a Dispatch worker process, for the frameworks whose web workers do not hold a broker connection */
  worker?: string[];
  /** where `pso make:migration <name>` puts its file, or the command that creates it */
  migration(projectDir: string, name: string): { argv?: string[]; files?: Record<string, string> };
  /** the production image's user (matches the Dockerfile of the template) */
  containerUser: string;
  /** the health check command run inside the container */
  healthcheck(port: number, mtls: boolean, healthPath: string): string[];
}

const curlHealth = (port: number, mtls: boolean, path: string): string[] =>
  ["CMD-SHELL", `curl -fsS --cacert /run/pso/tls/ca.crt ${mtls ? "--cert /run/pso/tls/tls.crt --key /run/pso/tls/tls.key " : ""}--resolve "$PSO_SERVICE_NAME:${port}:127.0.0.1" "https://$PSO_SERVICE_NAME:${port}${path}" >/dev/null || exit 1`];

const stamp = (): string => new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);

export const INTEGRATIONS: Readonly<Record<NativeRuntime, RuntimeIntegration>> = {
  dotnet: {
    runtime: "dotnet", label: "ASP.NET Core (.NET 10 LTS)", ecosystem: "nuget", template: "service-dotnet",
    vars: (i) => ({ name: i.name, Name: pascal(i.name), port: i.port, prefix: i.prefix, dbname: i.dbname, psoVersion: PSO_SDK_VERSION }),
    crudFiles: () => (rel) => /Controllers\/ProductsController\.cs$|Contracts\/ProductContracts\.cs$|Domain\/Product\.cs$|Services\/ProductService\.cs$|ProductsApiTests\.cs$|ProductContractTests\.cs$|Data\/Migrations\//.test(rel),
    lock: [["dotnet", "restore", "--force-evaluate"]],
    install: [["dotnet", "tool", "restore"], ["dotnet", "restore"]],
    build: [["dotnet", "build", "-c", "Release", "--no-restore", "-nologo", "-v", "q"]],
    test: [["dotnet", "test", "-c", "Release"]],
    // the service root holds the solution: `dotnet watch run` needs the web project itself
    dev: (_port, dir) => ["dotnet", "watch", "run", "--project", `src/${readdirProject(dir)}`, "--non-interactive"],
    migration: (dir, name) => {
      const project = readdirProject(dir);
      return { argv: ["dotnet", "ef", "migrations", "add", pascal(name), "--project", `src/${project}`, "--output-dir", "Data/Migrations"] };
    },
    containerUser: "1654:1654",
    healthcheck: (p, m, h) => curlHealth(p, m, h),
  },
  laravel: {
    runtime: "laravel", label: "Laravel 13 (PHP 8.4)", ecosystem: "composer", template: "service-laravel",
    vars: (i) => ({ name: i.name, port: i.port, prefix: i.prefix, dbname: i.dbname, psoVersion: PSO_SDK_VERSION }),
    crudFiles: () => (rel) => /ProductController\.php$|ProductRequest\.php$|ProductResource\.php$|Models\/Product\.php$|ProductService\.php$|create_products_table\.php$|ProductApiTest\.php$|ProductRulesTest\.php$/.test(rel),
    lock: [["composer", "update", "--no-install", "--no-interaction", "--no-progress", "--no-scripts"]],
    install: [["composer", "install", "--no-interaction", "--no-progress"]],
    build: [["composer", "install", "--no-dev", "--dry-run", "--no-interaction"], ["php", "artisan", "route:list", "--json"]],
    test: [["php", "vendor/bin/phpunit"]],
    dev: (port) => ["php", "artisan", "serve", "--host=0.0.0.0", `--port=${port}`],
    worker: ["php", "artisan", "pso:work"],
    migration: (_dir, name) => ({ files: { [`database/migrations/${laravelStamp()}_${name.replace(/-/g, "_")}.php`]: laravelMigration(name) } }),
    containerUser: "10001:10001",
    healthcheck: (p, m, h) => curlHealth(p, m, h),
  },
  fastapi: {
    runtime: "fastapi", label: "FastAPI (Python 3.13)", ecosystem: "python", template: "service-fastapi",
    vars: (i) => ({ name: i.name, port: i.port, prefix: i.prefix, dbname: i.dbname, psoVersion: PSO_SDK_VERSION }),
    crudFiles: () => (rel) => /routers\/products\.py$|schemas\/product\.py$|models\/product\.py$|services\/product_service\.py$|0002_create_products\.py$|test_products\.py$|test_product_schema\.py$/.test(rel),
    lock: [["uv", "lock"]],
    install: [["uv", "sync", "--locked"]],
    build: [["uv", "run", "python", "-m", "compileall", "-q", "app"]],
    test: [["uv", "run", "pytest", "-q"]],
    dev: (port) => ["uv", "run", "uvicorn", "app.main:app", "--reload", "--host", "0.0.0.0", "--port", String(port)],
    migration: (_dir, name) => ({ argv: ["uv", "run", "alembic", "revision", "-m", name.replace(/-/g, " "), `--rev-id=${stamp()}`] }),
    containerUser: "10001:10001",
    healthcheck: (p, m, h) => curlHealth(p, m, h),
  },
  django: {
    runtime: "django", label: "Django 5.2 LTS (Python 3.13)", ecosystem: "python", template: "service-django",
    vars: (i) => ({ name: i.name, port: i.port, prefix: i.prefix, dbname: i.dbname, psoVersion: PSO_SDK_VERSION }),
    crudFiles: () => (rel) => /^products\//.test(rel),
    lock: [["uv", "lock"]],
    install: [["uv", "sync", "--locked"]],
    build: [["uv", "run", "python", "manage.py", "check", "--deploy", "--fail-level", "ERROR", "--settings", "config.test_settings"]],
    test: [["uv", "run", "pytest", "-q"]],
    dev: (port) => ["uv", "run", "python", "manage.py", "runserver", `0.0.0.0:${port}`],
    worker: ["python", "manage.py", "pso_worker"],
    migration: (_dir, name) => ({ argv: ["uv", "run", "python", "manage.py", "makemigrations", "--name", name.replace(/-/g, "_")] }),
    containerUser: "10001:10001",
    healthcheck: (p, m, h) => curlHealth(p, m, h),
  },
  rust: {
    runtime: "rust", label: "PSO for Rust (experimental, Rust 1.100)", ecosystem: "cargo", template: "service-rust",
    // dotenv: the template keeps its commented settings file as __dotenv__.development (a distribution never carries a file named
    // .env*); the service gets it as .env.development, the file `pso dev` reads in development
    vars: (i) => ({ name: i.name, port: i.port, prefix: i.prefix, dbname: i.dbname, psoVersion: PSO_SDK_VERSION, dotenv: ".env" }),
    crudFiles: () => (rel) => /^src\/modules\/products\/|V1__create_products\.sql$|^tests\/products\.rs$|^tests\/product_request\.rs$/.test(rel),
    lock: [["cargo", "generate-lockfile"]],
    install: [["cargo", "fetch", "--locked"]],
    // the lint gate is part of the build: the template's Cargo.toml denies clippy::all and the panicking shortcuts
    build: [["cargo", "build", "--locked", "--all-targets"], ["cargo", "clippy", "--locked", "--all-targets", "--", "-D", "warnings"]],
    test: [["cargo", "test", "--locked"]],
    // the service reads PORT and HOST (pso dev sets both); cargo rebuilds on the next start, there is no in-process reload
    dev: () => ["cargo", "run", "--locked"],
    migration: (dir, name) => ({ files: { [`migrations/V${nextSqlVersion(join(dir, "migrations"))}__${name.replace(/-/g, "_")}.sql`]: sqlMigration(name) } }),
    containerUser: "10001:10001",
    healthcheck: (p, m, h) => curlHealth(p, m, h),
  },
  nestjs: {
    runtime: "nestjs", label: "NestJS 12 (experimental, Node.js 24)", ecosystem: "npm", template: "service-nestjs",
    // the PSO packages are the ones of the orchestrator: they travel in vendor/pso, the paths package.json names from the start
    vars: (i) => ({ name: i.name, port: i.port, prefix: i.prefix, dbname: i.dbname, dotenv: ".env", ...nodeVendorSpecs() }),
    crudFiles: () => (rel) => /^src\/modules\/products\/|V1__create_products\.sql$|^tests\/products\./.test(rel),
    lock: [["npm", "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"]],
    // npm ci always deletes node_modules first: it is skipped while they are the ones of package-lock.json
    install: [["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"]],
    installed: npmInstalled,
    build: [["npm", "run", "build"]],
    test: [["npm", "test"]],
    // the service reads PORT and HOST (pso dev sets both); it is compiled again on the next start, there is no in-process reload
    dev: () => ["npm", "run", "dev"],
    migration: (dir, name) => ({ files: { [`migrations/V${nextSqlVersion(join(dir, "migrations"))}__${name.replace(/-/g, "_")}.sql`]: sqlMigration(name) } }),
    containerUser: "10001:10001",
    healthcheck: (p, m, h) => curlHealth(p, m, h),
  },
};

/** The install steps that still have something to do in this project. */
export const installSteps = (i: RuntimeIntegration, projectDir: string): string[][] => (i.installed?.(projectDir) ? [] : i.install);

/** Whether node_modules holds exactly what package-lock.json names (npm records what it installed in node_modules/.package-lock.json). */
export function npmInstalled(dir: string): boolean {
  type Entry = { version?: string; integrity?: string; optional?: boolean; peer?: boolean };
  const packages = (f: string): Record<string, Entry> => (JSON.parse(readFileSync(f, "utf8")) as { packages?: Record<string, Entry> }).packages ?? {};
  try {
    const wanted = packages(join(dir, "package-lock.json")), have = packages(join(dir, "node_modules", ".package-lock.json"));
    const same = (a?: Entry, b?: Entry): boolean => !!a && !!b && a.version === b.version && a.integrity === b.integrity;
    // a lock that package.json has moved past is npm ci's to refuse
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>, root = wanted[""] as Record<string, unknown> | undefined;
    const inStep = ["dependencies", "devDependencies"].every((k) => JSON.stringify(Object.entries(manifest[k] ?? {}).sort()) === JSON.stringify(Object.entries(root?.[k] ?? {}).sort()));
    return inStep && Object.entries(wanted).every(([k, e]) => k === "" || (have[k] ? same(e, have[k]) : e.optional === true)) && Object.keys(have).every((k) => k in wanted);
  } catch { return false; }
}

/** The next version of a folder of `V<n>__<name>.sql` migrations (1 when there is none). */
export function nextSqlVersion(dir: string): number {
  const versions = existsSync(dir) ? readdirSync(dir).map((f) => /^V(\d+)__.+\.sql$/i.exec(f)?.[1]).filter((v): v is string => !!v).map(Number) : [];
  return versions.length ? Math.max(...versions) + 1 : 1;
}

function sqlMigration(name: string): string {
  return `-- ${name.replace(/-/g, " ")}. Migrations are append-only: an applied file must not change (its checksum is recorded); add a new one.
-- The service applies it at start, in a transaction, under a database lock.

`;
}

export const isNativeRuntime = (r: string): r is NativeRuntime => r in INTEGRATIONS;
export const integrationOf = (r: NativeRuntime): RuntimeIntegration => INTEGRATIONS[r];

/** The application project of a .NET service: the first project of its solution under src/. */
function readdirProject(dir: string): string {
  const slnx = existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith(".slnx")) : undefined;
  const m = slnx ? /src\/([A-Za-z0-9_.]+)\//.exec(readFileSync(join(dir, slnx), "utf8")) : null;
  return m?.[1] ?? pascal(dirName(dir));
}
const dirName = (dir: string): string => dir.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? dir;
const laravelStamp = (): string => { const s = stamp(); return `${s.slice(0, 4)}_${s.slice(4, 6)}_${s.slice(6, 8)}_${s.slice(8, 14)}`; };

function laravelMigration(name: string): string {
  return `<?php

use Illuminate\\Database\\Migrations\\Migration;
use Illuminate\\Database\\Schema\\Blueprint;
use Illuminate\\Support\\Facades\\Schema;

// ${name.replace(/-/g, " ")}. Migrations are append-only: never edit an applied one, add a new one.
return new class () extends Migration {
    public function up(): void
    {
    }

    public function down(): void
    {
    }
};
`;
}
