import { basename, relative, sep } from "node:path";
import { statSync } from "node:fs";
import { join } from "node:path";
import { cmp, diag, type Diagnostic } from "./diagnostics.ts";
import { walkFiles } from "./fswalk.ts";
import type { ServiceRuntime } from "./runtimes.ts";

/**
 * Inventory of a project that follows its framework's own conventions (ASP.NET Core, Laravel, FastAPI, Django). Unlike the Node and
 * Spring conventions, PSO does not impose a placement here: the framework decides where things live, and this only recognises the
 * places the framework (and the PSO templates, which follow it) uses, so Studio and the inspection commands can list them. Nothing is
 * executed or imported.
 */
interface NativeRule {
  kind: string;
  /** directory segments the file must be under, relative to the project root ("*" = any one segment) */
  under: readonly string[];
  /** the file name must end with this (extension included) */
  suffix: string;
  /** the id: the file name without `strip` (default: without the extension) or the directory that holds it */
  id?: "stem" | "parent";
  strip?: string;
}

const NATIVE_RULES: Readonly<Partial<Record<ServiceRuntime, readonly NativeRule[]>>> = {
  dotnet: [
    { kind: "controller", under: ["src", "*", "Controllers"], suffix: "Controller.cs" },
    { kind: "service", under: ["src", "*", "Services"], suffix: ".cs" },
    { kind: "dto", under: ["src", "*", "Contracts"], suffix: ".cs" },
    { kind: "entity", under: ["src", "*", "Domain"], suffix: ".cs" },
    { kind: "db-context", under: ["src", "*", "Data"], suffix: "DbContext.cs" },
    { kind: "migration", under: ["src", "*", "Data", "Migrations"], suffix: ".cs" },
    { kind: "middleware", under: ["src", "*", "Middleware"], suffix: "Middleware.cs" },
    { kind: "dispatch-handler", under: ["src", "*", "Dispatch"], suffix: "Handler.cs" },
    { kind: "events", under: ["src", "*", "Dispatch"], suffix: ".events.json", strip: ".events.json" },
  ],
  laravel: [
    { kind: "controller", under: ["app", "Http", "Controllers"], suffix: "Controller.php" },
    { kind: "request", under: ["app", "Http", "Requests"], suffix: "Request.php" },
    { kind: "resource", under: ["app", "Http", "Resources"], suffix: "Resource.php" },
    { kind: "middleware", under: ["app", "Http", "Middleware"], suffix: ".php" },
    { kind: "model", under: ["app", "Models"], suffix: ".php" },
    { kind: "service", under: ["app", "Services"], suffix: ".php" },
    { kind: "dispatch-handler", under: ["app", "Dispatch"], suffix: "Handler.php" },
    { kind: "provider", under: ["app", "Providers"], suffix: "ServiceProvider.php" },
    { kind: "migration", under: ["database", "migrations"], suffix: ".php" },
    { kind: "events", under: ["dispatch"], suffix: ".events.json", strip: ".events.json" },
  ],
  fastapi: [
    { kind: "router", under: ["app", "routers"], suffix: ".py" },
    { kind: "schema", under: ["app", "schemas"], suffix: ".py" },
    { kind: "model", under: ["app", "models"], suffix: ".py" },
    { kind: "service", under: ["app", "services"], suffix: ".py" },
    { kind: "dispatch-handler", under: ["app", "dispatch"], suffix: ".py" },
    { kind: "migration", under: ["migrations", "versions"], suffix: ".py" },
    { kind: "events", under: ["dispatch"], suffix: ".events.json", strip: ".events.json" },
  ],
  django: [
    { kind: "app", under: ["*"], suffix: "apps.py", id: "parent" },
    { kind: "views", under: ["*"], suffix: "views.py", id: "parent" },
    { kind: "serializers", under: ["*"], suffix: "serializers.py", id: "parent" },
    { kind: "models", under: ["*"], suffix: "models.py", id: "parent" },
    { kind: "dispatch-handler", under: ["*"], suffix: "handlers.py", id: "parent" },
    { kind: "migration", under: ["*", "migrations"], suffix: ".py" },
    { kind: "events", under: ["dispatch"], suffix: ".events.json", strip: ".events.json" },
  ],
  // a NestJS service has the folders of an orchestrator module, plus repositories/ and entities/ (PSO checks them: pso validate)
  nestjs: [
    { kind: "module", under: ["src", "modules", "*"], suffix: "MODULE.pso.ts", id: "parent" },
    { kind: "controller", under: ["src", "modules", "*", "controllers"], suffix: ".controller.ts", strip: ".controller.ts" },
    { kind: "service", under: ["src", "modules", "*", "services"], suffix: ".service.ts", strip: ".service.ts" },
    { kind: "mapper", under: ["src", "modules", "*", "mappers"], suffix: ".mapper.ts", strip: ".mapper.ts" },
    { kind: "provider", under: ["src", "modules", "*", "providers"], suffix: ".provider.ts", strip: ".provider.ts" },
    { kind: "repository", under: ["src", "modules", "*", "repositories"], suffix: ".repository.ts", strip: ".repository.ts" },
    { kind: "entity", under: ["src", "modules", "*", "entities"], suffix: ".entity.ts", strip: ".entity.ts" },
    { kind: "module-contract", under: ["src", "modules", "*", "contracts"], suffix: ".contract.ts", strip: ".contract.ts" },
    { kind: "request", under: ["src", "modules", "*", "dto", "request"], suffix: ".dto.ts", strip: ".dto.ts" },
    { kind: "response", under: ["src", "modules", "*", "dto", "response"], suffix: ".dto.ts", strip: ".dto.ts" },
    { kind: "migration", under: ["migrations"], suffix: ".sql" },
  ],
};

const IGNORED = new Set(["node_modules", "dist", "target", ".git", ".pso", "build", "bin", "obj", "vendor", ".venv", "venv", "__pycache__", "storage", "bootstrap"]);

export const hasNativeConvention = (r: ServiceRuntime): boolean => NATIVE_RULES[r] !== undefined;

export function discoverNative(projectRoot: string, runtime: ServiceRuntime): { resources: Array<{ key: string; kind: string; id: string; file: string }>; diagnostics: Diagnostic[] } {
  const rules = NATIVE_RULES[runtime] ?? [];
  const resources: Array<{ key: string; kind: string; id: string; file: string }> = [];
  const diagnostics: Diagnostic[] = [];
  if (!statSync(projectRoot, { throwIfNoEntry: false })?.isDirectory()) {
    diagnostics.push(diag("error", "PSO_NO_SOURCE_ROOT", `Project directory does not exist`, undefined, "Check the path declared in pso.workspace.json"));
    return { resources, diagnostics };
  }
  const { files, issues } = walkFiles(join(projectRoot), { ignore: IGNORED });
  for (const i of issues) diagnostics.push(diag(i.code === "PSO_FS_SYMLINK_SKIPPED" ? "warning" : "error", i.code, i.message, relative(projectRoot, i.path).split(sep).join("/")));
  for (const full of files) {
    const rel = relative(projectRoot, full).split(sep).join("/");
    const parts = rel.split("/");
    const dirs = parts.slice(0, -1);
    const name = basename(full);
    if (name === "__init__.py" || name === ".gitkeep") continue;
    // the most specific rule (longest directory pattern, then longest suffix) wins: Data/Migrations before Data
    const rule = [...rules].sort((a, b) => b.under.length - a.under.length || b.suffix.length - a.suffix.length).find((r) => {
      if (!name.endsWith(r.suffix) || dirs.length !== r.under.length) return false;
      return r.under.every((seg, i) => seg === "*" || seg === dirs[i]);
    });
    if (!rule) continue;
    const id = rule.id === "parent" ? (dirs[dirs.length - 1] ?? "") : name.slice(0, -(rule.strip ?? name.slice(name.lastIndexOf("."))).length);
    if (!id) continue;
    resources.push({ key: `${rule.kind}:${rule.id === "parent" ? id : rel}`, kind: rule.kind, id, file: rel });
  }
  resources.sort((a, b) => cmp(a.key, b.key));
  return { resources, diagnostics };
}
