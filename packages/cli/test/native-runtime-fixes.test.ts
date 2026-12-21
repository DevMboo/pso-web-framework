// The native runtimes (ASP.NET Core, Laravel, FastAPI, Django), 0.3.2 fixes:
//   --template empty     the reference CRUD is left out of the shared files too (DbContext, routes, settings), so the service compiles
//   make:migration       runs the runtime's own migration tool (it used to write a Flyway file into any service)
//   pso dev              the service receives its identity and prefix (PSO_SERVICE_NAME, PSO_SERVICE_PREFIX); .NET runs its web project
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { pso, tmp } from "./helpers.ts";
import { crudSections } from "../src/templates.ts";
import { integrationOf } from "../src/runtimes/integrations.ts";
import { devEnvironment } from "../src/dev.ts";
import type { ServiceDecl } from "@pso/core";

const dirs: string[] = [];
after(() => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* the OS reaps temp */ } } });

const SKIP = new Set([".pso", "vendor", "node_modules", ".venv", "bin", "obj"]);
function files(dir: string, base = dir): string[] {
  return readdirSync(dir).flatMap((n) => { const p = join(dir, n); return SKIP.has(n) ? [] : statSync(p).isDirectory() ? files(p, base) : [relative(base, p).replace(/\\/g, "/")]; });
}

test("crudSections keeps or drops the marked lines and blocks, and keeps the line endings", () => {
  const src = ["a", "b // pso:crud", "  // pso:crud-begin", "c", "  // pso:crud-end", "d  # pso:crud", "e"].join("\r\n");
  assert.equal(crudSections(src, true), ["a", "b", "c", "d", "e"].join("\r\n"));
  assert.equal(crudSections(src, false), ["a", "e"].join("\r\n"));
  assert.equal(crudSections("no marker\n", false), "no marker\n");
});

const RUNTIMES = ["dotnet", "laravel", "fastapi", "django"] as const;
const HEALTH: Record<(typeof RUNTIMES)[number], RegExp> = { dotnet: /HealthTests\.cs$/, laravel: /tests\/Feature\/HealthTest\.php$/, fastapi: /tests\/test_health\.py$/, django: /tests\/test_health\.py$/ };

test("--template empty leaves no trace of the reference CRUD; both templates keep a health test and no marker", async () => {
  const root = tmp("pso-native-empty-"); dirs.push(root);
  assert.equal((await pso(root, "create", "workspace", "shop")).code, 0);
  const ws = join(root, "shop");
  for (const rt of RUNTIMES) for (const tpl of ["empty", "crud"] as const) {
    const name = `${tpl.charAt(0)}-${rt}`;
    const r = await pso(ws, "create", "service", name, "--runtime", rt, "--template", tpl, "--no-lock");
    assert.equal(r.code, 0, r.err);
    const dir = join(ws, "services", name), all = files(dir);
    const text = all.map((f) => [f, readFileSync(join(dir, f), "utf8")] as const);
    for (const [f, t] of text) assert.doesNotMatch(t, /pso:crud/, `${name}/${f}: marker left`);
    assert.ok(all.some((f) => HEALTH[rt].test(f)), `${name}: health test`);
    const product = text.filter(([f, t]) => /product/i.test(f) || /\bProducts?\b|products\b/.test(t)).map(([f]) => f);
    if (tpl === "empty") assert.deepEqual(product, [], `${name}: CRUD left in ${product.join(", ")}`);
    else assert.ok(product.length > 0, `${name}: the CRUD is there`);
  }
  // the PSO outbox table is created by the first revision of every FastAPI service, with or without the CRUD
  assert.ok(files(join(ws, "services", "e-fastapi")).includes("migrations/versions/0001_create_pso_outbox.py"));
});

test("make:migration on a native service runs the runtime's tool (dry-run shows it, writes nothing)", async () => {
  const root = tmp("pso-native-mig-"); dirs.push(root);
  assert.equal((await pso(root, "create", "workspace", "shop")).code, 0);
  const ws = join(root, "shop");
  const expected: Record<(typeof RUNTIMES)[number], RegExp> = { dotnet: /dotnet ef migrations add AddNotes/, laravel: /add_notes\.php/, fastapi: /alembic revision -m add notes/, django: /manage\.py makemigrations/ };
  for (const rt of RUNTIMES) {
    assert.equal((await pso(ws, "create", "service", `s-${rt}`, "--runtime", rt, "--db", "postgres", "--no-lock")).code, 0);
    const dir = join(ws, "services", `s-${rt}`), before = files(dir);
    const r = await pso(ws, "make:migration", "add-notes", "--service", `s-${rt}`, "--dry-run", "--toolchain", "docker");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, expected[rt], `${rt}: ${r.out}`);
    assert.doesNotMatch(r.out, /\.sql\b/, `${rt}: no Flyway file`);
    assert.deepEqual(files(dir), before, `${rt}: dry-run wrote nothing`);
  }
});

test("pso dev gives a native service its identity and prefix; .NET runs its web project", () => {
  const s = { name: "orders", path: "services/orders", runtime: "django", role: "service", port: 8082, prefix: "/orders", health: "/health/ready" } as ServiceDecl;
  const root = tmp("pso-native-dev-"); dirs.push(root);
  const { env } = devEnvironment(root, s, { PSO_SERVICE_NAME: "wrong" }, false);
  assert.equal(env["PSO_SERVICE_NAME"], "orders", "the workspace declares it: the environment cannot replace it");
  assert.equal(env["PSO_SERVICE_PREFIX"], "/orders");
  const spring = devEnvironment(root, { ...s, runtime: "spring-boot" } as ServiceDecl, {}, false).env;
  assert.equal(spring["PSO_SERVICE_NAME"], undefined, "Spring takes them from application.yml");
});

test(".NET dev runs the web project under src/", async () => {
  const root = tmp("pso-native-dotnet-"); dirs.push(root);
  assert.equal((await pso(root, "create", "workspace", "shop")).code, 0);
  assert.equal((await pso(join(root, "shop"), "create", "service", "billing", "--runtime", "dotnet", "--no-lock")).code, 0);
  assert.deepEqual(integrationOf("dotnet").dev(5000, join(root, "shop", "services", "billing")), ["dotnet", "watch", "run", "--project", "src/Billing", "--non-interactive"]);
});

test("the orchestrator's reference module binds to a native service that serves /products", async () => {
  const { servicesServing } = await import("../src/crud-binding.ts");
  const { loadWorkspace } = await import("@pso/core");
  const { PRODUCT } = await import("../src/crud-spec.ts");
  const root = tmp("pso-native-bind-"); dirs.push(root);
  assert.equal((await pso(root, "create", "workspace", "shop")).code, 0);
  const ws = join(root, "shop");
  for (const rt of RUNTIMES) assert.equal((await pso(ws, "create", "service", `c-${rt}`, "--runtime", rt, "--no-lock")).code, 0);
  assert.equal((await pso(ws, "create", "service", "plain", "--runtime", "fastapi", "--template", "empty", "--no-lock")).code, 0);
  assert.deepEqual(servicesServing(ws, loadWorkspace(ws).config!, PRODUCT).sort(), RUNTIMES.map((rt) => `c-${rt}`).sort());
});

test("routes:inspect finds the handlers of a native service by its framework's convention", async () => {
  const { nativeHandlers } = await import("../src/commands-studio.ts");
  const root = tmp("pso-native-handlers-"); dirs.push(root);
  assert.equal((await pso(root, "create", "workspace", "shop")).code, 0);
  const ws = join(root, "shop");
  const expected: Record<(typeof RUNTIMES)[number], string[]> = {
    dotnet: ["src/HDotnet/Controllers/ProductsController.cs"],
    laravel: ["routes/api.php", "app/Http/Controllers/ProductController.php"],
    fastapi: ["app/routers/products.py"],
    django: ["products/urls.py", "products/views.py"],
  };
  for (const rt of RUNTIMES) {
    assert.equal((await pso(ws, "create", "service", `h-${rt}`, "--runtime", rt, "--no-lock")).code, 0);
    const dir = join(ws, "services", `h-${rt}`);
    assert.deepEqual(nativeHandlers(dir, rt, "products"), expected[rt], rt);
    assert.deepEqual(nativeHandlers(dir, rt, "orders"), [], `${rt}: nothing serves /orders`);
  }
});

test("security checks see whether a native service is wired to its kit's deny-by-default security", async () => {
  const { nativeDenyByDefault } = await import("../src/commands-security.ts");
  const { writeFileSync } = await import("node:fs");
  const root = tmp("pso-native-deny-"); dirs.push(root);
  assert.equal((await pso(root, "create", "workspace", "shop")).code, 0);
  const ws = join(root, "shop");
  const unwire: Record<(typeof RUNTIMES)[number], [string, RegExp]> = {
    dotnet: ["src/DDotnet/Program.cs", /app\.UsePso\(\);/], laravel: ["bootstrap/app.php", /Pso::middleware\(\$m\)/],
    fastapi: ["app/main.py", /pso\.install\(app\)/], django: ["config/settings.py", /"pso_django\.drf\.Authenticated"/],
  };
  for (const rt of RUNTIMES) {
    assert.equal((await pso(ws, "create", "service", `d-${rt}`, "--runtime", rt, "--no-lock")).code, 0);
    const dir = join(ws, "services", `d-${rt}`);
    assert.equal(nativeDenyByDefault(dir, rt), undefined, `${rt}: generated service denies by default`);
    const [file, re] = unwire[rt];
    const text = readFileSync(join(dir, file), "utf8");
    assert.match(text, re, `${rt}: wiring present`);
    writeFileSync(join(dir, file), text.replace(re, rt === "django" ? '"rest_framework.permissions.AllowAny"' : rt === "laravel" ? "null" : "pass  # removed"));
    assert.ok(nativeDenyByDefault(dir, rt), `${rt}: unwired service is reported`);
  }
});

test("Studio takes the health of a service running in a container from the container's health check", async () => {
  const { containerVerdict } = await import("../src/studio-data.ts");
  const row = (state: string, health: string) => ({ service: "catalog", name: "shop-local-catalog-1", state, health, status: "", ports: "", image: "" });
  assert.equal(containerVerdict(undefined), undefined);
  assert.equal(containerVerdict(row("exited", "")), undefined, "a stopped container: the live probe and pso dev decide");
  assert.equal(containerVerdict(row("running", "healthy"))?.state, "healthy");
  assert.equal(containerVerdict(row("running", "unhealthy"))?.state, "unhealthy");
  assert.equal(containerVerdict(row("running", "starting"))?.state, "degraded");
  assert.equal(containerVerdict(row("running", ""))?.state, "unknown");
});

test("services:health reads a service's container when nothing answers on its port, and the port when something does", async () => {
  const { containerProbe } = await import("../src/commands-services.ts");
  const s = { name: "catalog", path: "catalog", runtime: "fastapi", role: "service", port: 8081 } as never;
  const row = (state: string, health: string) => ({ service: "catalog", name: "shop-local-catalog-1", state, health, status: "", ports: "", image: "" });
  const down = { name: "catalog", url: "http://127.0.0.1:8081/health", status: "DOWN" as const, httpStatus: null, ms: null };
  const up = { ...down, status: "UP" as const, httpStatus: 200, ms: 4 };
  assert.deepEqual(containerProbe(s, down, []), { ...down, via: "host", container: null, containerHealth: null }, "no container: the port decides");
  const stopped = containerProbe(s, down, [row("exited", "")]);
  assert.equal(stopped.via, "host", "a stopped container is not running: the port decides");
  assert.equal(stopped.status, "DOWN"); assert.equal(stopped.container, "shop-local-catalog-1"); assert.equal(stopped.containerHealth, "exited");
  const c = containerProbe(s, down, [row("running", "healthy")]);
  assert.equal(c.status, "UP"); assert.equal(c.via, "container"); assert.equal(c.container, "shop-local-catalog-1");
  assert.match(c.url, /container shop-local-catalog-1 \(Docker health check\)/);
  assert.equal(containerProbe(s, down, [row("running", "unhealthy")]).status, "DOWN");
  assert.equal(containerProbe(s, down, [row("running", "starting")]).status, "DOWN");
  assert.equal(containerProbe(s, down, [row("running", "")]).status, "UNKNOWN");
  assert.equal(containerProbe(s, up, [row("running", "unhealthy")]).via, "host", "a port that answers (pso dev) wins over a container");
  assert.equal(containerProbe(s, { ...down, httpStatus: 503 }, [row("running", "healthy")]).status, "DOWN", "an answer on the port is never replaced");
});
