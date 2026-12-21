// Fixes of the problems the 0.3.2 tutorials found in the native runtimes (ASP.NET Core, Laravel, FastAPI, Django):
//   deploy:plan --target native   refuses image-only services up front (it failed on a lock file it never copied)
//   make:client                   a missing contract of a native service points to the orchestrator's folder, not make:contract
//   dispatch:outbox               checks the SDK outbox is set up and exits 0; fails only when the service lacks it
//   make:app (Django)             registers the application in INSTALLED_APPS, config/urls.py and the Dockerfile
//   make:dispatch-handler (.NET)  the payload record carries the declared fields
//   routes:inspect (FastAPI)      a router app/main.py does not include is named as such
//   pso build                     never repeats an install step in the build line
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pso, tmp } from "./helpers.ts";
import { integrationOf } from "../src/runtimes/integrations.ts";
import { csharpPayloadRecord, eventsFileOf, nativeDispatchHandler } from "../src/runtimes/dispatch-make.ts";
import { nativeHandlers } from "../src/commands-studio.ts";

const dirs: string[] = [];
after(() => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* the OS reaps temp */ } } });

async function workspace(services: Array<[string, string]>): Promise<string> {
  const base = tmp("pso-tut-fix-"); dirs.push(base);
  assert.equal((await pso(base, "create", "workspace", "shop")).code, 0);
  const ws = join(base, "shop");
  for (const [name, rt] of services) {
    const r = await pso(ws, "create", "service", name, "--runtime", rt, "--no-lock");
    assert.equal(r.code, 0, r.err);
  }
  return ws;
}
const svcDir = (ws: string, name: string) => join(ws, "services", name);

test("pso build: the build steps never repeat an install step (one uv sync in the printed line)", () => {
  for (const rt of ["dotnet", "laravel", "fastapi", "django"] as const) {
    const i = integrationOf(rt);
    const installs = new Set(i.install.map((s) => s.join(" ")));
    for (const b of i.build) assert.ok(!installs.has(b.join(" ")), `${rt}: ${b.join(" ")} is already an install step`);
  }
});

test("deploy:plan --target native refuses services deployed as images, and says which deployment to use", async () => {
  const ws = await workspace([["catalog", "fastapi"]]);
  const art = join(ws, ".infra", "work", "artifacts");
  mkdirSync(join(art, "catalog"), { recursive: true });
  writeFileSync(join(art, "manifest.json"), JSON.stringify([{ service: "catalog", runtime: "fastapi", file: "uv.lock", sha256: "0".repeat(64), bytes: 1 }]));
  const r = await pso(ws, "deploy:plan", "--target", "native", "--dir", join(ws, "out"), "--release", "1.0.0");
  assert.notEqual(r.code, 0);
  assert.match(r.err, /catalog \(FastAPI \(Python 3\.13\)\) is deployed as an image/);
  assert.match(r.err, /pso deploy:plan --env <name>/);
  assert.doesNotMatch(r.err, /missing or does not match its recorded checksum/);
});

test("make:client: a native service without a contract is pointed to the orchestrator's contract folder", async () => {
  const ws = await workspace([["catalog", "fastapi"], ["orders", "fastapi"]]);
  const r = await pso(ws, "make:client", "catalog", "--service", "orders");
  assert.notEqual(r.code, 0);
  assert.match(r.err, /"catalog" is a fastapi service, which has no contract folder of its own/);
  assert.match(r.err, /"service": "catalog"/);
  assert.doesNotMatch(r.err, /make:contract/);
});

test("dispatch:outbox on a native service: already set up -> exit 0 and how to publish; missing -> exit 1 and what to add", async () => {
  const ws = await workspace([["dj", "django"], ["fa", "fastapi"], ["dn", "dotnet"], ["lv", "laravel"]]);
  for (const s of ["dj", "fa", "dn", "lv"]) {
    const r = await pso(ws, "dispatch:outbox", "--service", s);
    assert.equal(r.code, 0, `${s}: ${r.err}`);
    assert.match(r.out, /the transactional outbox is already set up; nothing to change/);
    assert.match(r.out, /publish: /);
  }
  const settings = join(svcDir(ws, "dj"), "config", "settings.py");
  writeFileSync(settings, readFileSync(settings, "utf8").replace(/^\s*"pso_django",\r?\n/m, ""));
  const r = await pso(ws, "dispatch:outbox", "--service", "dj");
  assert.equal(r.code, 1);
  assert.match(r.err, /does not set it up/);
  assert.match(r.err, /Add "pso_django" to INSTALLED_APPS/);
});

test("make:app (Django) registers the application in INSTALLED_APPS, config/urls.py and the Dockerfile, once", async () => {
  const ws = await workspace([["orders", "django"]]);
  const d = svcDir(ws, "orders");
  const r = await pso(ws, "make:app", "billing", "--service", "orders");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /updated\s+config\/settings\.py/);
  assert.match(r.out, /updated\s+config\/urls\.py/);
  assert.match(r.out, /updated\s+Dockerfile/);
  const settings = readFileSync(join(d, "config", "settings.py"), "utf8");
  assert.match(settings, /INSTALLED_APPS = \[[^\]]*"billing",\r?\n\]/);
  assert.match(readFileSync(join(d, "config", "urls.py"), "utf8"), /include\("billing\.urls"\)/);
  assert.match(readFileSync(join(d, "Dockerfile"), "utf8"), /^COPY billing billing$/m);
  const dry = await pso(ws, "make:app", "billing", "--service", "orders", "--dry-run");
  assert.doesNotMatch(dry.out, /updated/, "already registered: nothing to update");
});

test("make:dispatch-handler (.NET): the payload record has the declared fields, optional ones nullable", async () => {
  assert.equal(csharpPayloadRecord("OrdersPlaced", { required: ["orderId"], properties: { orderId: { type: "string" }, fail: { type: "boolean" }, total: { type: "number" }, n: { type: "integer" } } }),
    "public sealed record OrdersPlaced(string OrderId, bool? Fail, decimal? Total, long? N);");
  assert.equal(csharpPayloadRecord("Empty", undefined), "public sealed record Empty();");
  // what make:dispatch-event writes for an optional field
  assert.equal(csharpPayloadRecord("OrdersPlaced", { required: ["orderId"], properties: { orderId: { type: "string" }, fail: { type: ["boolean", "null"] } } }),
    "public sealed record OrdersPlaced(string OrderId, bool? Fail);");
  const ws = await workspace([["billing", "dotnet"]]);
  const d = svcDir(ws, "billing");
  const rel = eventsFileOf(d, "dotnet", "billing");
  mkdirSync(join(d, ...rel.split("/").slice(0, -1)), { recursive: true });
  writeFileSync(join(d, ...rel.split("/")), JSON.stringify({ events: [{ name: "orders.placed", version: 1, channel: "orders.placed", publish: false, schema: { type: "object", required: ["orderId"], properties: { orderId: { type: "string" }, fail: { type: ["boolean", "null"] } } } }] }));
  nativeDispatchHandler(d, "dotnet", "billing", "orders.placed", { dryRun: false, force: false });
  const proj = rel.split("/")[1]!;
  const cs = readFileSync(join(d, "src", proj, "Dispatch", "OrdersPlacedHandler.cs"), "utf8");
  assert.match(cs, /public sealed record OrdersPlaced\(string OrderId, bool\? Fail\);/);
  assert.doesNotMatch(cs, /\(string Id\)/);
});

test("routes:inspect (FastAPI): a router that app/main.py does not include is named as not included", () => {
  const d = mkdtempSync(join(tmpdir(), "pso-fa-")); dirs.push(d);
  mkdirSync(join(d, "app", "routers"), { recursive: true });
  writeFileSync(join(d, "app", "routers", "orders.py"), 'router = APIRouter(prefix="/orders")\n');
  writeFileSync(join(d, "app", "routers", "products.py"), 'router = APIRouter(prefix="/products")\n');
  writeFileSync(join(d, "app", "main.py"), "from app.routers import products\napp.include_router(products.router, prefix=pso.prefix)\n");
  assert.deepEqual(nativeHandlers(d, "fastapi", "products"), ["app/routers/products.py"]);
  assert.match(nativeHandlers(d, "fastapi", "orders")[0]!, /^app\/routers\/orders\.py \(not included in app\/main\.py: add app\.include_router\(orders\.router, prefix=pso\.prefix\)\)$/);
  writeFileSync(join(d, "app", "main.py"), "from app.routers.orders import router as orders_router\napp.include_router(orders_router, prefix=pso.prefix)\n");
  assert.deepEqual(nativeHandlers(d, "fastapi", "orders"), ["app/routers/orders.py"]);
});
