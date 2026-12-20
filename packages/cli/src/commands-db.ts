import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CliError, writeFiles } from "./fsx.ts";
import { str } from "./args.ts";
import { emit, requireWorkspace, kebabName, type Command } from "./commands.ts";
import { integrationOf, isNativeRuntime } from "./runtimes/integrations.ts";
import { ensurePrepared, runSteps } from "./runtimes/lifecycle.ts";
import { runTool } from "./runtimes/toolchain.ts";

export const DB_COMMANDS: Record<string, Command> = {
  "make:migration": {
    usage: "pso make:migration <name> --service <name> [--toolchain auto|native|docker] [--dry-run] [--json]",
    summary: "Create the next database migration of a PostgreSQL-backed service, with its runtime's own tool: Flyway (V<n>__<name>.sql) for Spring Boot, a Laravel migration, `dotnet ef migrations add`, an Alembic revision or `manage.py makemigrations`",
    run(ctx) {
      const { root, config } = requireWorkspace(ctx);
      const name = kebabName(ctx.positionals[0], "migration");
      const svc = config.services.find((s) => s.name === str(ctx.flags["service"]));
      if (!svc) throw new CliError("--service must name a service of this workspace", `Known: ${config.services.map((s) => s.name).join(", ")}`);
      if (svc.db !== "postgres") throw new CliError(`Service "${svc.name}" has no database`, "Create it with `pso create service <name> --db postgres`");
      const dryRun = ctx.flags["dry-run"] === true;
      const serviceDir = join(root, ...svc.path.split("/"));
      if (isNativeRuntime(svc.runtime)) {
        // the runtime's own migration: a file the framework reads (Laravel) or the framework's generator (EF Core, Alembic, Django)
        const integ = integrationOf(svc.runtime);
        const plan = integ.migration(serviceDir, name);
        if (plan.files) {
          const files = Object.fromEntries(Object.entries(plan.files).map(([rel, text]) => [`${svc.path}/${rel}`, text]));
          const res = writeFiles(root, files, { dryRun });
          emit(ctx, { dryRun, files: res }, res.map((r) => `${dryRun ? "[dry-run] " : ""}${r.action.padEnd(10)} ${r.path}`).join("\n"));
          return 0;
        }
        const argv = plan.argv!;
        if (dryRun) {
          emit(ctx, { dryRun, command: argv, cwd: svc.path }, `[dry-run] would run in ${svc.path}: ${argv.join(" ")}`);
          return 0;
        }
        const before = new Set(listTree(serviceDir));
        const tc = ensurePrepared(ctx, serviceDir, svc.runtime);
        runSteps(tc, serviceDir, integ.install, `installing the dependencies of ${svc.name}`);
        // the framework loads its settings to find the models (Django's manage.py): the service's identity is enough, no secret
        const r = runTool(tc, serviceDir, argv, { env: { PSO_SERVICE_NAME: svc.name, PSO_SERVICE_PREFIX: svc.prefix ?? "" } });
        if (r.error) throw new CliError(`${argv[0]} could not be started (${r.error.message})`);
        if (r.status !== 0) throw new CliError(`\`${argv.join(" ")}\` failed${tc.mode === "docker" ? ` (in ${tc.image})` : ""}`, `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split(/\r?\n/).slice(-12).join("\n"));
        const created = listTree(serviceDir).filter((f) => !before.has(f)).map((f) => `${svc.path}/${f}`);
        emit(ctx, { dryRun, command: argv, files: created.map((path) => ({ action: "created", path })) },
          [`ran        ${argv.join(" ")}`, ...created.map((f) => `created    ${f}`),
            // nothing written (Django: no model changed since the last migration): the tool's own words say why
            ...(created.length ? [] : ((r.stdout ?? "").trim() || (r.stderr ?? "").trim()).split(/\r?\n/).slice(-4).map((l) => `           ${l}`))].join("\n"));
        return 0;
      }
      // Spring Boot: the next Flyway version
      const dir = join(serviceDir, "src", "main", "resources", "db", "migration");
      const existing = existsSync(dir) ? readdirSync(dir) : [];
      const versions = existing.map((f) => /^V(\d+)__/.exec(f)?.[1]).filter((v): v is string => !!v).map(Number);
      const next = (versions.length ? Math.max(...versions) : 0) + 1;
      const file = `V${next}__${name.replace(/-/g, "_")}.sql`;
      if (existing.some((f) => f.endsWith(`__${name.replace(/-/g, "_")}.sql`))) throw new CliError(`A migration named "${name}" already exists`);
      const rel = `${svc.path}/src/main/resources/db/migration/${file}`;
      const res = writeFiles(root, { [rel]: `-- ${name}\n-- Migrations are immutable once applied: add a new version instead of editing this one.\n` }, { dryRun });
      emit(ctx, { dryRun, files: res }, res.map((r) => `${dryRun ? "[dry-run] " : ""}${r.action.padEnd(10)} ${r.path}`).join("\n"));
      return 0;
    },
  },
};

/** The project's files (relative, "/"), without dependency and build folders: what a generator added is the difference. */
function listTree(dir: string, base = ""): string[] {
  const skip = new Set(["node_modules", "vendor", ".venv", "bin", "obj", ".pso", "__pycache__", ".git", "storage", ".pytest_cache"]);
  const out: string[] = [];
  for (const e of readdirSync(join(dir, base), { withFileTypes: true })) {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!skip.has(e.name)) out.push(...listTree(dir, rel)); }
    else out.push(rel);
  }
  return out;
}
