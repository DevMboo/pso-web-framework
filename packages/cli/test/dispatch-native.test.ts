import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { renderTemplate } from "../src/templates.ts";
import { integrationOf } from "../src/runtimes/integrations.ts";
import { installedNativeProvider, nativeConsumers, nativeDispatchEnv, planNativeInstall, planNativeRemove, readNativeDispatch } from "../src/runtimes/dispatch-native.ts";

// the real service templates, rendered into a temporary directory: the planner edits what `pso create service --runtime ...` writes
function service(runtime: "dotnet" | "laravel" | "fastapi" | "django", name = "billing"): { dir: string; svc: { name: string; path: string; runtime: typeof runtime; port: number } } {
  const integ = integrationOf(runtime);
  const files = renderTemplate(integ.template, integ.vars({ name, port: 8081, prefix: "/billing", dbname: "billing" }));
  const dir = mkdtempSync(join(tmpdir(), `pso-dn-${runtime}-`));
  for (const [rel, text] of Object.entries(files)) { const f = join(dir, ...rel.split("/")); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); }
  return { dir, svc: { name, path: ".", runtime, port: 8081 } };
}
const apply = (w: Array<[string, string]>) => { for (const [f, c] of w) { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, c); } };

test("ASP.NET Core: the provider package, the call in Program.cs (not the marker comment) and the declaration", () => {
  const { dir, svc } = service("dotnet");
  assert.equal(installedNativeProvider(dir, "dotnet"), null);
  const p = planNativeInstall(svc as never, dir, "redis");
  apply(p.writes);
  assert.ok(p.relock, "the lock file follows the new package");
  assert.match(readFileSync(join(dir, "src", "Billing", "Billing.csproj"), "utf8"), /<PackageReference Include="Pso\.Dispatch\.Redis" \/>/);
  const program = readFileSync(join(dir, "src", "Billing", "Program.cs"), "utf8");
  assert.match(program, /^pso\.AddRedisDispatch\(\);/m);
  assert.match(program, /^using Pso\.Dispatch\.Redis;/m);
  assert.equal(installedNativeProvider(dir, "dotnet"), "redis");
  assert.deepEqual(readNativeDispatch(dir), { provider: "redis", enabled: false });
  assert.deepEqual(planNativeInstall(svc as never, dir, "redis").writes, [], "idempotent");
  assert.throws(() => planNativeInstall(svc as never, dir, "kafka"), /already has the redis client/);
  apply(planNativeRemove(svc as never, dir).writes);
  assert.equal(installedNativeProvider(dir, "dotnet"), null);
  assert.doesNotMatch(readFileSync(join(dir, "src", "Billing", "Program.cs"), "utf8"), /^pso\.AddRedisDispatch/m);
});

test("Laravel: the exact client library in composer.json; Kafka uses the rdkafka extension of the image (no lock change)", () => {
  const { dir, svc } = service("laravel", "inventory");
  const r = planNativeInstall(svc as never, dir, "rabbitmq"); apply(r.writes);
  assert.equal(JSON.parse(readFileSync(join(dir, "composer.json"), "utf8")).require["php-amqplib/php-amqplib"], "3.7.5");
  assert.equal(installedNativeProvider(dir, "laravel"), "rabbitmq");
  apply(planNativeRemove(svc as never, dir).writes);
  const k = planNativeInstall(svc as never, dir, "kafka"); apply(k.writes);
  assert.equal(k.relock, false);
  assert.equal(JSON.parse(readFileSync(join(dir, "composer.json"), "utf8")).require["ext-rdkafka"], "*");
});

test("FastAPI and Django: the provider as an extra of the exact pso-sdk dependency", () => {
  for (const rt of ["fastapi", "django"] as const) {
    const { dir, svc } = service(rt, "reports");
    apply(planNativeInstall(svc as never, dir, "kafka").writes);
    assert.match(readFileSync(join(dir, "pyproject.toml"), "utf8"), /"pso-sdk\[kafka\]==0\.3\.0"/);
    assert.equal(installedNativeProvider(dir, rt), "kafka");
    apply(planNativeRemove(svc as never, dir).writes);
    assert.match(readFileSync(join(dir, "pyproject.toml"), "utf8"), /"pso-sdk==0\.3\.0"/);
  }
});

test("environment defaults come from the declaration only when it exists; handlers are read from code, not comments", () => {
  const { dir, svc } = service("laravel", "inventory");
  assert.deepEqual(nativeDispatchEnv(dir), {});
  apply(planNativeInstall(svc as never, dir, "redis").writes);
  assert.deepEqual(nativeDispatchEnv(dir), { PSO_DISPATCH_ENABLED: "false", PSO_DISPATCH_PROVIDER: "redis" });
  assert.deepEqual(nativeConsumers(dir, "laravel"), [], "the example in the provider's doc comment is not a handler");
  const f = join(dir, "app", "Providers", "AppServiceProvider.php");
  writeFileSync(f, readFileSync(f, "utf8").replace("public function boot(): void\n    {\n", "public function boot(): void\n    {\n        $this->app->make(\\Pso\\Laravel\\Handlers::class)->on('orders.placed', \\App\\Dispatch\\ReserveStock::class, 'inventory');\n"));
  assert.deepEqual(nativeConsumers(dir, "laravel").map((c) => [c.event, c.group]), [["orders.placed", "inventory"]]);
});

test("make:dispatch-event / make:dispatch-handler for the native runtimes: the shared contract file, each runtime's handler, registered", async () => {
  const { nativeDispatchEvent, nativeDispatchHandler, eventsFileOf } = await import("../src/runtimes/dispatch-make.ts");
  const spec = { name: "billing.product-created", version: 1, channel: "products", key: "productId", consumeOnly: true, schema: { type: "object", required: ["productId"], properties: { productId: { type: "string" } } } };
  const expect: Record<string, [string, RegExp, string, RegExp]> = {
    dotnet: ["src/Billing/Dispatch/BillingProductCreatedHandler.cs", /IDispatchHandler<BillingProductCreated>/, "src/Billing/Program.cs", /pso\.AddHandler<Billing\.Dispatch\.BillingProductCreatedHandler, Billing\.Dispatch\.BillingProductCreated>\("billing\.product-created"\);/],
    laravel: ["app/Dispatch/BillingProductCreatedHandler.php", /class BillingProductCreatedHandler/, "app/Providers/AppServiceProvider.php", /->on\('billing\.product-created', \\App\\Dispatch\\BillingProductCreatedHandler::class\);/],
    fastapi: ["app/dispatch/billing_product_created.py", /@pso\.handler\("billing\.product-created"\)/, "app/main.py", /^from app\.dispatch import billing_product_created/m],
    django: ["products/handlers.py", /@handler\("billing\.product-created"\)/, "products/handlers.py", /def on_billing_product_created/],
  };
  for (const [rt, [handler, hre, reg, rre]] of Object.entries(expect)) {
    const { dir } = service(rt as "dotnet", "billing");
    assert.throws(() => nativeDispatchHandler(dir, rt as never, "billing", "billing.product-created", { dryRun: false, force: false }), /does not declare billing\.product-created/, "a handler of an undeclared event is refused");
    apply(Object.entries(nativeDispatchEvent(dir, rt as never, "billing", spec)).map(([k, v]) => [join(dir, ...k.split("/")), v]) as Array<[string, string]>);
    const ev = JSON.parse(readFileSync(join(dir, ...eventsFileOf(dir, rt as never, "billing").split("/")), "utf8"));
    assert.equal(ev.events.at(-1).publish, false);
    assert.throws(() => nativeDispatchEvent(dir, rt as never, "billing", spec), /already declared/);
    const r = nativeDispatchHandler(dir, rt as never, "billing", "billing.product-created", { dryRun: false, force: false });
    assert.match(readFileSync(join(dir, ...handler.split("/")), "utf8"), hre, `${rt}: handler`);
    assert.match(readFileSync(join(dir, ...reg.split("/")), "utf8"), rre, `${rt}: registration`);
    assert.deepEqual(r.notes, [], `${rt}: nothing left to do by hand`);
    const { nativeConsumers } = await import("../src/runtimes/dispatch-native.ts");
    assert.ok(nativeConsumers(dir, rt as never).some((c) => c.event === "billing.product-created"), `${rt}: discovered by dispatch:consumers`);
  }
});
