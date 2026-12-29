import { selectOrchestrators } from "./orchestrators.ts";
import { isOrchestratorDir } from "./project-structure.ts";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join, relative, resolve, sep } from "node:path";
import { discover, loadWorkspace, validateWorkspaceShape, topoOrder, WORKSPACE_FILE, hasErrors, formatDiagnostic, type ServiceDecl, type WorkspaceConfig } from "@pso/core";
import { CliError } from "./fsx.ts";
import { str } from "./args.ts";
import { emit, requireWorkspace, kebabName, type Command, type Ctx } from "./commands.ts";
import { startStudio } from "./studio.ts";
import { buildSite, serveSite } from "./portal/build.ts";
import { tmpdir } from "node:os";
import { rmSync } from "node:fs";
import { CLI_VERSION } from "./portal/content.ts";
import { routeRows } from "./http-static.ts";
import { orchestratorComponentDir, orchestratorModulesDir } from "./project-structure.ts";

function openBrowser(url: string, ctx: Ctx): void {
  if (ctx.flags["no-open"] === true || process.env["PSO_NO_BROWSER"]) return;
  const [cmd, args] = process.platform === "win32" ? ["cmd.exe", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try { spawn(cmd, args, { stdio: "ignore", detached: true }).unref(); } catch { /* the URL is printed anyway */ }
}

function untilSignal(stop: () => Promise<void>, ctx: Ctx): Promise<void> {
  return new Promise((done) => {
    let stopping = false;
    const h = () => { if (stopping) return; stopping = true; ctx.print("\nstopping..."); stop().then(done, done); };
    process.once("SIGINT", h); process.once("SIGTERM", h);
  });
}

const rowsOf = (root: string, ws: WorkspaceConfig, name?: string) => selectOrchestrators(ws, name).flatMap((orch) =>
  // a route forwards to `service`, or (an action route) calls the services its metadata declares: the first is its target
  routeRows(join(root, ...orch.path.split("/"))).map((r) => ({ ...r, orchestrator: orch.name, service: r.service || r.services[0] || "", file: `${orch.path}/${r.file}`, guard: r.guard })));

export const STUDIO_COMMANDS: Record<string, Command> = {
  "studio": {
    usage: "pso studio [--port N] [--no-open] [--remote] [--frontend-ops] [--testing] [--ops]",
    summary: "Open the local developer dashboard (live services, graph, routes, config, security, logs)",
    async run(ctx) {
      const { root } = requireWorkspace(ctx);
      const remote = ctx.flags["remote"] === true, frontendOps = ctx.flags["frontend-ops"] === true, infraOps = ctx.flags["ops"] === true, testing = ctx.flags["testing"] === true;
      const s = await startStudio({ root, port: Number(str(ctx.flags["port"]) ?? 0), remote, frontendOps, ops: infraOps, testing });
      ctx.print(`PSO Studio (${[remote ? "remote management ENABLED: deployments and credentials can be managed from this page" : "", frontendOps ? "frontend operations ENABLED: validate, build, development servers, local publish and rollback" : "", testing && !infraOps ? "test runs ENABLED: the Testing Center runs pso test in this workspace" : "", infraOps ? "infrastructure operations ENABLED: provision, repair, rotate, start and stop containers (each needs a typed confirmation)" : ""].filter(Boolean).join("; ") || "read-only"}, loopback only)\n  ${s.url}\nThe URL contains a one-time access token; do not share it. Press Ctrl+C to stop.`);
      openBrowser(s.url, ctx);
      await untilSignal(s.close, ctx);
      return 0;
    },
  },

  "docs": {
    usage: "pso docs [--port N] [--no-open] [--repository <https-url>] | pso docs --build <dir> [--repository <https-url>] [--json]",
    summary: "Serve the documentation portal locally, or write the complete static site (search, llms.txt, AI context) with --build",
    async run(ctx) {
      const { ALL_COMMANDS } = await import("./registry.ts");
      const repo = str(ctx.flags["repository"]);
      if (repo && !/^https:\/\//.test(repo)) throw new CliError("--repository must be an https URL");
      const opts = repo ? { repository: repo } : {};
      const out = str(ctx.flags["build"]);
      if (out) {
        const dir = resolve(ctx.cwd, out);
        const r = buildSite(dir, ALL_COMMANDS, opts);
        emit(ctx, { directory: dir, version: r.version, pages: r.pages.length, files: r.files.length }, `wrote ${r.pages.length} pages and ${r.files.length} files (version ${r.version}) to ${dir}`);
        return 0;
      }
      const dir = join(tmpdir(), `pso-docs-${CLI_VERSION}-${process.pid}`);
      buildSite(dir, ALL_COMMANDS, opts);
      const d = await serveSite(dir, Number(str(ctx.flags["port"]) ?? 0));
      ctx.print(`Documentation ${CLI_VERSION}: ${d.url}
Press Ctrl+C to stop.`);
      openBrowser(d.url, ctx);
      await untilSignal(async () => { await d.close(); rmSync(dir, { recursive: true, force: true }); }, ctx);
      return 0;
    },
  },

  "graph": {
    usage: "pso graph [--mermaid] [--json]",
    summary: "Show service dependencies and orchestrator routes together",
    run(ctx) {
      const { root, config } = requireWorkspace(ctx);
      const deps = config.services.flatMap((s) => (s.dependsOn ?? []).map((d) => ({ from: s.name, to: d, kind: "depends-on" })));
      const orch = config.services.find((s) => s.role === "orchestrator");
      const routes = orch ? rowsOf(root, config).map((r) => ({ from: r.orchestrator, to: r.service, kind: "route", label: `${r.method} ${r.path}` })) : [];
      const order = topoOrder(new Map(config.services.map((s) => [s.name, s.dependsOn ?? []] as [string, string[]])));
      if (ctx.flags["mermaid"] === true) {
        const id = (n: string) => n.replace(/-/g, "_");
        ctx.print(["graph LR", ...deps.map((e) => `  ${id(e.from)} -->|depends on| ${id(e.to)}`), ...routes.filter((e) => e.to).map((e) => `  ${id(e.from)} -.->|${e.label}| ${id(e.to)}`)].join("\n"));
      } else emit(ctx, { nodes: config.services.map((s) => s.name), dependencies: deps, routes, startupOrder: order }, [`startup order: ${order.join(" -> ")}`, ...deps.map((e) => `${e.from} depends on ${e.to}`), ...routes.map((e) => `${e.from} routes ${e.label} -> ${e.to || "(answered by the orchestrator)"}`)].join("\n"));
      return 0;
    },
  },

  "routes:inspect": {
    usage: "pso routes:inspect <id-or-path> [--orchestrator <name>] [--json]",
    summary: "Show one orchestrator route in full: target, access policy, contract and the service-side handler",
    run(ctx) {
      const { root, config } = requireWorkspace(ctx);
      const q = ctx.positionals[0];
      const all = rowsOf(root, config, str(ctx.flags["orchestrator"]));
      const find = (rows: typeof all) => rows.find((x) => x.id === q) ?? rows.find((x) => x.path === q && x.method === "GET") ?? rows.find((x) => x.path === q || x.module === q);
      const owners = [...new Set(all.map((x) => x.orchestrator))].filter((o) => find(all.filter((x) => x.orchestrator === o)));
      if (owners.length > 1) throw new CliError(`Several orchestrators have a route "${q}": ${owners.join(", ")}`, "Say which one with --orchestrator <name>");
      const r = find(all);
      if (!r) throw new CliError(`No route "${q ?? ""}"`, "Use a route id or exact path; see `pso routes:list`");
      const svc = config.services.find((s) => s.name === r.service);
      const orchRoot = join(root, ...(config.services.find((s) => s.name === r.orchestrator)!.path.split("/")));
      const contractFile = join(orchestratorComponentDir(orchRoot, "contracts"), `${r.module}.contract.json`);
      const moduleContracts = join(orchestratorModulesDir(orchRoot), r.module, "contracts"); // a module's typed contract (modular structure)
      const typed = existsSync(moduleContracts) ? readdirSync(moduleContracts).filter((f) => f.endsWith(".contract.ts")) : [];
      const contract = existsSync(contractFile) ? (JSON.parse(readFileSync(contractFile, "utf8")) as unknown) : typed.length ? { typed: typed.map((f) => `${relative(root, join(moduleContracts, f)).split(sep).join("/")}`) } : null;
      const handlers = svc && svc.runtime === "spring-boot" ? discover(join(root, ...svc.path.split("/")), "spring-boot").resources.filter((x) => x.kind === "controller").map((x) => x.file).filter((f) => {
        // the exact path (a forwarding route), or the class mapping of its first segment (a layered controller: @RequestMapping("/products") + "/{id}")
        const src = readFileSync(join(root, ...svc.path.split("/"), ...f.split("/")), "utf8");
        const first = r.path.split("/").filter(Boolean)[0];
        return src.includes(`"${r.path}"`) || (first !== undefined && !first.startsWith(":") && new RegExp(`@RequestMapping\\(\\s*(?:value\\s*=\\s*|path\\s*=\\s*)?"/${first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`).test(src));
      }) : svc ? nativeHandlers(join(root, ...svc.path.split("/")), svc.runtime, r.path.split("/").filter(Boolean)[0]) : [];
      const data = { ...r, serviceDeclared: !!svc, servicePort: svc?.port ?? null, contract, handlers: handlers.map((h) => `${svc!.path}/${h}`) };
      emit(ctx, data, [`${r.method} ${r.path}  ->  ${r.service}${svc ? `:${svc.port}` : " (UNDECLARED)"}${r.upstream !== r.path ? ` ${r.upstream}` : ""}`, `access:   ${r.public ? "public" : `guard ${r.guard ?? "(none: denied)"}`}${r.scopes.length ? `, scopes ${r.scopes.join(", ")}` : ""}`, `defined:  ${r.file}`, `contract: ${contract ? ((contract as { typed?: string[] }).typed ? `typed (${(contract as { typed: string[] }).typed.join(", ")})` : "present") : "none"}`, `handlers: ${data.handlers.join(", ") || "none found"}`].join("\n"));
      return 0;
    },
  },

  "init": {
    usage: "pso init [--dry-run] [--force] [--json]",
    summary: "Create pso.workspace.json in the current directory from the Node/Spring projects found in it",
    run(ctx) {
      const root = resolve(ctx.cwd);
      const file = join(root, WORKSPACE_FILE);
      if (existsSync(file) && ctx.flags["force"] !== true) throw new CliError(`${WORKSPACE_FILE} already exists`, "Use --force to regenerate it (existing declarations would be replaced)");
      const found: ServiceDecl[] = [];
      let nextSvc = 8081;
      for (const d of readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules").sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const n = d.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
        if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(n)) continue;
        if (existsSync(join(root, d.name, "pom.xml"))) found.push({ name: n, path: d.name, runtime: "spring-boot", role: "service", port: nextSvc++, health: "/actuator/health" });
        else if (existsSync(join(root, d.name, "package.json")) && existsSync(join(root, d.name, "src", "main.ts"))) found.push({ name: n, path: d.name, runtime: "node", role: "orchestrator", port: 3000, health: "/health/ready" });
      }
      const orchs = found.filter((s) => s.role === "orchestrator");
      // another Node project is an orchestrator only when it has the structure of one; anything else is a service
      let nextOrch = 3001;
      for (const o of orchs.slice(1)) if (isOrchestratorDir(join(root, o.path))) o.port = nextOrch++; else { o.role = "service"; o.port = nextSvc++; }
      const name = root.split(/[\\/]/).pop()!.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "workspace";
      const cfg: WorkspaceConfig = { schemaVersion: 1, name: /^[a-z]/.test(name) ? name : `w-${name}`, services: found };
      const ds = validateWorkspaceShape(cfg);
      if (hasErrors(ds)) throw new CliError(ds.map(formatDiagnostic).join("\n"));
      if (ctx.flags["dry-run"] !== true) writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
      emit(ctx, { dryRun: ctx.flags["dry-run"] === true, workspace: cfg }, `${ctx.flags["dry-run"] === true ? "[dry-run] " : ""}${WORKSPACE_FILE}: ${found.length} project(s) found${found.map((s) => `\n  ${s.name} (${s.runtime}, ${s.role}) :${s.port}`).join("")}`);
      return 0;
    },
  },
};

export { kebabName, loadWorkspace };

/**
 * The files of an ASP.NET Core, Laravel, FastAPI, Django or Rust service that serve the first path segment, by each framework's own
 * convention: a controller's [Route], the routes file and its controllers, a router's prefix, a DRF router registration and its view set,
 * a Rust Router's paths, a NestJS @Controller's path.
 */
export function nativeHandlers(dir: string, runtime: string, first: string | undefined): string[] {
  if (!first || first.startsWith(":")) return [];
  const seg = first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const read = (p: string): string => { try { return readFileSync(p, "utf8"); } catch { return ""; } };
  const rel = (p: string): string => relative(dir, p).split(sep).join("/");
  const files = (d: string, ext: string, depth = 1): string[] => {
    if (!existsSync(d)) return [];
    return readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? (depth > 0 && !["bin", "obj", "vendor", ".venv", "node_modules", ".pso", "migrations", "tests"].includes(e.name) ? files(join(d, e.name), ext, depth - 1) : []) : e.name.endsWith(ext) ? [join(d, e.name)] : []);
  };
  switch (runtime) {
    case "dotnet":
      return files(join(dir, "src"), ".cs", 2).filter((p) => new RegExp(`\\[Route\\(\\s*"/?${seg}(/|")`).test(read(p))).map(rel);
    case "laravel": {
      const routes = join(dir, "routes", "api.php"), src = read(routes);
      const lines = src.split("\n").filter((l) => new RegExp(`['"]/?${seg}(/|['"])`).test(l));
      const ctrls = [...new Set(lines.flatMap((l) => [...l.matchAll(/([A-Za-z0-9_]+)::class/g)].map((m) => m[1]!)))];
      return lines.length ? [rel(routes), ...ctrls.map((c) => join(dir, "app", "Http", "Controllers", `${c}.php`)).filter(existsSync).map(rel)] : [];
    }
    case "fastapi": {
      // a router answers only once app/main.py includes it: name the others as such (the service answers 404 for them)
      const main = read(join(dir, "app", "main.py"));
      const included = new Set<string>();
      const alias = new Map<string, string>();
      for (const m of main.matchAll(/^from\s+app\.routers(?:\.([A-Za-z0-9_]+))?\s+import\s+([^\n#]+)/gm)) {
        for (const part of m[2]!.replace(/[()]/g, "").split(",").map((x) => x.trim()).filter(Boolean)) {
          const [name, as] = part.split(/\s+as\s+/).map((x) => x.trim());
          if (m[1]) alias.set(as ?? name!, m[1]); // from app.routers.orders import router [as x]
          else alias.set(`${as ?? name!}.router`, name!); // from app.routers import orders [as x]
        }
      }
      for (const m of main.matchAll(/include_router\(\s*([A-Za-z0-9_.]+)/g)) { const leaf = alias.get(m[1]!); if (leaf) included.add(leaf); }
      return files(join(dir, "app"), ".py", 2).filter((p) => new RegExp(`prefix\\s*=\\s*["']/${seg}["']`).test(read(p))).map((p) => {
        const leaf = p.split(sep).pop()!.replace(/\.py$/, "");
        return /[\\/]routers[\\/]/.test(p) && !included.has(leaf) ? `${rel(p)} (not included in app/main.py: add app.include_router(${leaf}.router, prefix=pso.prefix))` : rel(p);
      });
    }
    case "django": {
      const out: string[] = [];
      for (const urls of files(dir, "urls.py", 1)) {
        const m = new RegExp(`register\\(\\s*r?["']${seg}["']\\s*,\\s*([A-Za-z0-9_]+)`).exec(read(urls));
        if (!m) continue;
        out.push(rel(urls));
        for (const v of files(join(urls, ".."), ".py", 0)) if (new RegExp(`class ${m[1]}\\b`).test(read(v))) out.push(rel(v));
      }
      return out;
    }
    case "nestjs": {
      const modules = join(dir, "src", "modules");
      return files(modules, ".controller.ts", 2).filter((p) => new RegExp(`@Controller\\(\\s*["'\`]/?${seg}(/|["'\`])`).test(read(p))).map(rel);
    }
    case "rust":
      // a module's routes.rs names its paths in a routes! table (GET "/products" ...) or in Router calls (.get("/products", ...));
      // its handlers are the controller.rs beside it
      return files(join(dir, "src"), ".rs", 2).filter((p) => new RegExp(`(?:\\.(?:get|post|put|patch|delete|route)\\([^"]*|\\b(?:GET|POST|PUT|PATCH|DELETE)\\s+)"/${seg}(/|")`).test(read(p)))
        .flatMap((p) => [p, ...(/routes\.rs$/.test(p) && existsSync(join(p, "..", "controller.rs")) ? [join(p, "..", "controller.rs")] : [])]).map(rel);
    default: return [];
  }
}
