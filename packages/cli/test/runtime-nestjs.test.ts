// The experimental NestJS runtime in the CLI: the --experimental gate, the service-nestjs template (with and without the CRUD), its
// generators, what `pso validate` checks in it, and what the runtime refuses because it does not have it. The generated code is compiled
// and its own tests run with the dependencies of this repository: nothing is installed.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { spawn } from "node:child_process";
import { EXPERIMENTAL_RUNTIMES, isExperimentalRuntime, RUNTIMES } from "@pso/core";
import { pso, tmp } from "./helpers.ts";
import { parseEnvFile } from "../src/project-env.ts";
import { TEMPLATES_DIR } from "../src/templates.ts";
import { installSteps, integrationOf, npmInstalled } from "../src/runtimes/integrations.ts";
import { lockFileOf, repinNpmLock } from "../src/runtimes/lifecycle.ts";
import { nestDiagnostics, nestServiceScopes } from "../src/runtimes/nestjs-check.ts";
import { modulesList } from "../src/runtimes/nestjs-modules.ts";
import { nativeDenyByDefault } from "../src/commands-security.ts";
import { nativeHandlers } from "../src/commands-studio.ts";

const REPO = join(import.meta.dirname, "..", "..", "..");
const dirs: string[] = [];
after(() => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* the OS reaps temp */ } } });

const SKIP = new Set(["node_modules", "dist", "vendor", ".pso"]);
function files(dir: string, base = dir): string[] {
  return readdirSync(dir).flatMap((n) => { const p = join(dir, n); return SKIP.has(n) ? [] : statSync(p).isDirectory() ? files(p, base) : [relative(base, p).replace(/\\/g, "/")]; });
}
const text = (...p: string[]): string => readFileSync(join(...p), "utf8");

interface Ws { root: string; ok(...argv: string[]): Promise<string>; fails(...argv: string[]): Promise<string> }
async function workspace(prefix: string): Promise<Ws> {
  const dir = tmp(prefix); dirs.push(dir);
  assert.equal((await pso(dir, "create", "workspace", "shop")).code, 0);
  const root = join(dir, "shop");
  return {
    root,
    ok: async (...argv) => { const r = await pso(root, ...argv); assert.equal(r.code, 0, `pso ${argv.join(" ")}\n${r.out}${r.err}`); return r.out; },
    fails: async (...argv) => { const r = await pso(root, ...argv); assert.notEqual(r.code, 0, `pso ${argv.join(" ")} should fail\n${r.out}`); return r.err; },
  };
}
const NEST = ["--runtime", "nestjs", "--experimental", "--no-lock"];

/** One workspace with a service of each template, for the tests that only read it or add modules of their own. */
let shared: Promise<Ws> | undefined;
const services = (): Promise<Ws> => (shared ??= (async () => {
  const ws = await workspace("pso-nest-");
  await ws.ok("create", "service", "catalog", ...NEST);
  await ws.ok("create", "service", "plain", ...NEST, "--template", "empty", "--db", "none");
  return ws;
})());

/** Runs a Node program in the service, with this repository's node_modules in place of an installation. */
async function node(dir: string, ...args: string[]): Promise<{ code: number | null; out: string }> {
  if (!existsSync(join(dir, "node_modules"))) symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"), "junction");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^PSO_|^NODE_TEST_CONTEXT$|^NODE_OPTIONS$/.test(k)));
  const child = spawn(process.execPath, args, { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += String(d); }); child.stderr.on("data", (d) => { out += String(d); });
  return { code: await new Promise((ok) => child.on("close", ok)), out };
}
const tsc = (dir: string) => node(dir, join(REPO, "node_modules", "typescript", "bin", "tsc"), "--noEmit", "-p", ".");

test("nestjs is an experimental runtime: pso create asks for --experimental, and Spring Boot stays the default", async () => {
  assert.equal(isExperimentalRuntime("nestjs"), true);
  assert.ok(EXPERIMENTAL_RUNTIMES.includes("nestjs"));
  assert.equal(RUNTIMES.nestjs.packages, "npm");
  const ws = await workspace("pso-nest-gate-");
  const refused = await ws.fails("create", "service", "catalog", "--runtime", "nestjs", "--no-lock");
  assert.match(refused, /experimental/);
  assert.match(refused, /--runtime nestjs --experimental/);
  assert.deepEqual(readdirSync(join(ws.root, "services")).filter((d) => d !== ".gitkeep"), [], "nothing was written");
  await ws.ok("create", "service", "billing");
  assert.equal((JSON.parse(text(ws.root, "pso.workspace.json")) as { services: Array<{ runtime: string }> }).services[0]!.runtime, "spring-boot");
});

test("the service-nestjs template: the folders of a PSO module, the CRUD or none, no marker left, the PSO packages in vendor/pso", async () => {
  const ws = await services();
  for (const [name, crud] of [["catalog", true], ["plain", false]] as const) {
    const dir = join(ws.root, "services", name), all = files(dir);
    for (const f of all) assert.doesNotMatch(text(dir, f), /pso:crud|\{\{\w+\}\}/, `${name}/${f}: marker or variable left`);
    for (const f of ["src/main.ts", "src/modules/index.ts", "tests/service.test.ts", "migrations/README.md", "Dockerfile", ".dockerignore", ".gitignore", "tsconfig.json"]) assert.ok(all.includes(f), `${name}: ${f}`);
    assert.ok(!all.includes("nest-cli.json"), "no Nest CLI");
    const product = all.filter((f) => /product/i.test(f)).sort();
    assert.deepEqual(product, crud ? [
      "migrations/V1__create_products.sql", "src/modules/products/MODULE.pso.ts", "src/modules/products/contracts/products.contract.ts", "src/modules/products/controllers/products.controller.ts",
      "src/modules/products/dto/request/product.dto.ts", "src/modules/products/dto/response/product-page.dto.ts", "src/modules/products/dto/response/product.dto.ts", "src/modules/products/entities/product.entity.ts",
      "src/modules/products/mappers/products.mapper.ts", "src/modules/products/repositories/products.repository.ts", "src/modules/products/services/products.service.ts",
      "tests/products.integration.test.ts", "tests/products.test.ts",
    ] : []);
    assert.deepEqual(modulesList(text(dir, "src", "modules", "index.ts"))?.names, crud ? ["ProductsModule"] : []);
    assert.deepEqual(parseEnvFile(text(dir, ".env.development")), {}, `${name}: every setting is commented out`);
    assert.match(text(dir, ".gitignore"), /^\.env$/m);
    // exact versions, and the PSO packages as files of the project
    const manifest = JSON.parse(text(dir, "package.json")) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
    for (const [n, v] of Object.entries({ ...manifest.dependencies, ...manifest.devDependencies })) {
      if (n.startsWith("@pso/")) assert.ok(existsSync(join(dir, ...v.replace(/^file:/, "").split("/"))), `${n}: ${v}`);
      else assert.match(v, /^\d+\.\d+\.\d+$/, `${n} has an exact version`);
    }
    const docker = text(dir, "Dockerfile");
    assert.match(docker, /^USER 10001/m, "the container runs without privileges");
    assert.match(docker, /npm ci/);
    assert.equal(nativeDenyByDefault(dir, "nestjs"), undefined, "deny by default is wired");
    assert.deepEqual(nestDiagnostics(dir), [], `${name}: pso validate finds nothing`);
  }
  const listed = (JSON.parse(text(ws.root, "pso.workspace.json")) as { services: Array<Record<string, unknown>> }).services.map((s) => [s["name"], s["runtime"], s["health"], s["prefix"], s["db"]]);
  assert.deepEqual(listed, [["catalog", "nestjs", "/health/ready", "/catalog", "postgres"], ["plain", "nestjs", "/health/ready", "/plain", undefined]]);
  assert.deepEqual(nestServiceScopes(join(ws.root, "services", "catalog")), ["products:read", "products:write"]);
  assert.deepEqual(nativeHandlers(join(ws.root, "services", "catalog"), "nestjs", "products"), ["src/modules/products/controllers/products.controller.ts"]);
  const bare = tmp("pso-nest-bare-"); dirs.push(bare);
  mkdirSync(join(bare, "src")); writeFileSync(join(bare, "src", "main.ts"), "NestFactory.create(AppModule);\n");
  assert.match(nativeDenyByDefault(bare, "nestjs") ?? "", /startService/);
});

test("the commented settings file of service-nestjs names every variable the runtime reads", () => {
  const listed = new Set(text(TEMPLATES_DIR, "service-nestjs", "__dotenv__.development").match(/\b(?:PSO_[A-Z0-9_]+|PORT|HOST)\b/g));
  const src = join(REPO, "packages", "nestjs", "src");
  const read = new Set(readdirSync(src).filter((f) => f !== "testing.ts").flatMap((f) => [...text(src, f).matchAll(/["'`](PSO_[A-Z0-9_]*[A-Z0-9]|PORT|HOST)["'`]/g)].map((m) => m[1]!)));
  // the codes of the diagnostics are not variables
  const codes = new Set(["PSO_ROUTE_ACCESS", "PSO_DATABASE", "PSO_CONFIG_INVALID_VALUE"]);
  assert.ok(read.size > 20, "the settings reader was found");
  assert.deepEqual([...read].filter((v) => !listed.has(v) && !codes.has(v)).sort(), [], "read by the runtime, missing from the file");
  const known = ["nestjs", "http", "security", "core"].flatMap((p) => files(join(REPO, "packages", p, "src")).map((f) => text(REPO, "packages", p, "src", f))).join("\n");
  const suffix = (v: string): string => v.replace(/^PSO_(UPSTREAM_INVENTORY|OAUTH|JWT_INTROSPECTION|JWT_REVOCATION)_?/, "");
  const unknown = [...listed].filter((v) => !known.includes(v) && !["PSO_UPSTREAM_INVENTORY", "PSO_UPSTREAM_BILLING_API"].includes(v) && !known.includes(suffix(v)) && !v.endsWith("_FILE"));
  assert.deepEqual(unknown.sort(), [], "in the file, unknown to the runtime");
});

test("the nestjs integration: lock file, commands, migrations numbered after the last one, npm ci only when it has work to do", () => {
  const nest = integrationOf("nestjs");
  assert.equal(lockFileOf("nestjs"), "package-lock.json");
  for (const step of [...nest.lock, ...nest.install]) assert.ok(step.includes("--ignore-scripts"), "no package runs a script while it is installed");
  const dir = tmp("pso-nest-int-"); dirs.push(dir);
  mkdirSync(join(dir, "migrations")); writeFileSync(join(dir, "migrations", "V4__a.sql"), "");
  assert.deepEqual(Object.keys(nest.migration(dir, "add-stock").files ?? {}), ["migrations/V5__add_stock.sql"]);

  const write = (f: string, v: unknown): void => { mkdirSync(join(dir, f, ".."), { recursive: true }); writeFileSync(join(dir, f), JSON.stringify(v)); };
  const root = { dependencies: { a: "1.0.0" } }, a = { version: "1.0.0", integrity: "sha512-a" };
  assert.equal(npmInstalled(dir), false, "no lock file");
  write("package.json", root); write("package-lock.json", { packages: { "": root, "node_modules/a": a, "node_modules/b": { version: "1.0.0", optional: true } } });
  assert.equal(npmInstalled(dir), false, "nothing installed");
  write("node_modules/.package-lock.json", { packages: { "node_modules/a": a } });
  assert.equal(npmInstalled(dir), true, "an optional package of another platform may be absent");
  assert.deepEqual(installSteps(nest, dir), []);
  write("node_modules/.package-lock.json", { packages: { "node_modules/a": { ...a, integrity: "sha512-other" } } });
  assert.deepEqual(installSteps(nest, dir), nest.install, "other bytes: installed again");
  write("node_modules/.package-lock.json", { packages: { "node_modules/a": a } }); write("package.json", { dependencies: { a: "1.0.1" } });
  assert.equal(npmInstalled(dir), false, "package.json moved past the lock: npm ci says so");
});

test("PSO packages packed again: their hashes in package-lock.json follow, every other pin stays", () => {
  const dir = tmp("pso-nest-lock-"); dirs.push(dir);
  mkdirSync(join(dir, "vendor", "pso"), { recursive: true }); writeFileSync(join(dir, "vendor", "pso", "pso-core.tgz"), "new bytes");
  const other = { version: "1.0.0", resolved: "https://registry.npmjs.org/a", integrity: "sha512-a" };
  const write = (resolved: string): void => writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ packages: { "node_modules/@pso/core": { resolved, integrity: "sha512-old" }, "node_modules/a": other } }));
  write("file:vendor/pso/pso-core.tgz");
  repinNpmLock(dir, ["vendor/pso/pso-core.tgz"]);
  const lock = JSON.parse(text(dir, "package-lock.json")) as { packages: Record<string, { integrity: string }> };
  assert.equal(lock.packages["node_modules/@pso/core"]!.integrity, `sha512-${createHash("sha512").update("new bytes").digest("base64")}`);
  assert.deepEqual(lock.packages["node_modules/a"], other);
  write("file:vendor/pso/pso-core-0.1.0.tgz");
  repinNpmLock(dir, ["vendor/pso/pso-core.tgz"]);
  assert.equal(existsSync(join(dir, "package-lock.json")), false, "a lock of another PSO version is resolved again");
  repinNpmLock(dir, ["vendor/pso/pso-core.tgz"]);
});

const CONTRACT = {
  name: "stock", version: "1.0.0", service: "stock",
  schemas: { Level: { type: "object", properties: { sku: { type: "string" }, quantity: { type: "integer" } }, required: ["sku", "quantity"] } },
  operations: [{ id: "levelsGet", method: "GET", path: "/levels/{sku}", response: { $ref: "Level" } }],
};

test("make:* writes one file in the folder of its layer, lists it in the module, and the result compiles and passes its tests", async () => {
  const ws = await workspace("pso-nest-make-");
  await ws.ok("create", "service", "catalog", ...NEST);
  const dir = join(ws.root, "services", "catalog"), at = ["--service", "catalog"], M = "src/modules/orders";
  const created = async (...argv: string[]): Promise<string[]> => [...(await ws.ok(...argv, ...at)).matchAll(/^created\s+(\S+)/gm)].map((m) => m[1]!);
  assert.deepEqual(await created("make:module", "orders"), [`${M}/MODULE.pso.ts`]);
  assert.deepEqual(modulesList(text(dir, "src", "modules", "index.ts"))?.names, ["ProductsModule", "OrdersModule"]);
  for (const [argv, file] of [
    [["make:controller", "orders"], "controllers/orders.controller.ts"], [["make:controller", "orders", "refunds", "--prefix", "/orders/refunds"], "controllers/refunds.controller.ts"],
    [["make:service", "orders", "--export"], "services/orders.service.ts"], [["make:entity", "orders", "order"], "entities/order.entity.ts"], [["make:repository", "orders"], "repositories/orders.repository.ts"],
    [["make:dto", "orders", "create-order", "--fields", "sku:string,quantity:integer"], "dto/request/create-order.dto.ts"], [["make:dto", "orders", "order", "--response"], "dto/response/order.dto.ts"],
    [["make:mapper", "orders", "order"], "mappers/order.mapper.ts"], [["make:contract", "orders", "order"], "contracts/order.contract.ts"], [["make:provider", "payments", "--module", "orders"], "providers/payments.provider.ts"],
  ] as const) assert.deepEqual(await created(...argv), [`${M}/${file}`], argv.join(" "));
  assert.deepEqual(await created("make:migration", "create-orders"), ["services/catalog/migrations/V2__create_orders.sql"]);
  await ws.ok("create", "orchestrator", "gateway");
  const contracts = join(ws.root, "orchestrators", "gateway", "src", ".app", "contracts");
  mkdirSync(contracts, { recursive: true }); writeFileSync(join(contracts, "stock.contract.json"), JSON.stringify(CONTRACT));
  const client = await created("make:client", "stock", "--module", "orders");
  assert.equal(client.length, 2, client.join(", "));
  assert.ok(client.every((f) => /^src\/modules\/orders\/(providers|contracts)\//.test(f)), client.join(", "));

  const mod = text(dir, M, "MODULE.pso.ts");
  assert.match(mod, /controllers: \[OrdersController, RefundsController\]/);
  assert.match(mod, /TypeOrmModule\.forFeature\(\[OrderEntity\]\)/);
  assert.match(mod, /exports: \[OrdersService\]/);
  for (const c of ["OrdersService", "OrdersRepository", "PaymentsProvider"]) assert.match(/providers: \[([^\]]*)\]/.exec(mod)?.[1] ?? "", new RegExp(`\\b${c}\\b`));

  // what is refused changes nothing
  const before = files(dir).map((f) => text(dir, f)).join("\0");
  assert.match(await ws.fails("make:service", "orders", ...at), /already exists/);
  assert.match(await ws.fails("make:service", "nope", ...at), /Module "nope" does not exist/);
  assert.match(await ws.fails("make:guard", "orders", ...at), /not available for a NestJS service: access is declared on each route/);
  assert.match(await ws.fails("make:crud", "invoice", ...at), /not available for a NestJS service/);
  for (const argv of [["dispatch:install", "redis"], ["dispatch:outbox"], ["make:dispatch-event", "orders.placed"], ["make:dispatch-handler", "orders.placed"]]) assert.match(await ws.fails(...argv, ...at), /PSO Dispatch is not available in the experimental NestJS runtime/, argv.join(" "));
  assert.match(await ws.fails("channels:enable", ...at), /PSO Channels is not available in the experimental NestJS runtime/);
  assert.equal(files(dir).map((f) => text(dir, f)).join("\0"), before);

  assert.deepEqual(nestDiagnostics(dir), []);
  const [types, run] = await Promise.all([tsc(dir), (async () => { await new Promise((r) => setTimeout(r, 200)); return node(dir, "--import", "@pso/testing/register", "--test", "--test-force-exit", "tests/service.test.ts", "tests/products.test.ts"); })()]);
  assert.equal(types.code, 0, types.out);
  assert.equal(run.code, 0, run.out);
});

test("a service without a database has no entity and no repository", async () => {
  const ws = await services(), at = ["--service", "plain"];
  await ws.ok("make:module", "orders", ...at);
  assert.match(await ws.fails("make:entity", "orders", "order", ...at), /has no database/);
  assert.match(await ws.fails("make:repository", "orders", ...at), /has no database/);
  await ws.ok("make:service", "orders", ...at);
});

test("make:entity and make:repository keep their one name in the other runtimes", async () => {
  const ws = await workspace("pso-nest-other-");
  await ws.ok("create", "service", "billing", "--runtime", "fastapi", "--no-lock");
  await ws.ok("make:entity", "invoice", "--service", "billing");
  assert.match(await ws.fails("make:entity", "billing", "invoice", "--service", "billing"), /Unexpected argument "invoice"/);
});

test("pso validate: the database in repositories only, every file in its layer, every module and controller listed", () => {
  const dir = tmp("pso-nest-validate-"); dirs.push(dir);
  const put = (f: string, t: string): void => { mkdirSync(join(dir, f, ".."), { recursive: true }); writeFileSync(join(dir, f), t); };
  const codes = (): string[] => nestDiagnostics(dir).map((d) => `${d.severity} ${d.code} ${d.file}`);
  assert.deepEqual(codes(), ["error PSO_NO_SOURCE_ROOT src/modules/index.ts"]);
  const M = "src/modules/orders";
  put("src/modules/index.ts", `import { OrdersModule } from "./orders/MODULE.pso";\nexport const modules = [OrdersModule];\n`);
  put(`${M}/MODULE.pso.ts`, "@Module({ controllers: [OrdersController] })\nexport class OrdersModule {}\n");
  put(`${M}/controllers/orders.controller.ts`, `import { OrdersService } from "../services/orders.service";\nexport class OrdersController {}\n`);
  put(`${M}/repositories/orders.repository.ts`, `import { Repository } from "typeorm";\nexport class OrdersRepository {}\n`);
  put(`${M}/services/orders.service.ts`, `// import { DataSource } from "typeorm";\nimport { OrdersRepository } from "../repositories/orders.repository";\nexport class OrdersService {}\n`);
  assert.deepEqual(codes(), [], "a comment is not an import; a service uses a repository");
  for (const line of [`import { DataSource } from "typeorm";`, `import { InjectRepository } from "@nestjs/typeorm";`, `const pg = require("pg");`, `const pg = await import("pg");`]) {
    put(`${M}/services/orders.service.ts`, `${line}\nexport class OrdersService {}\n`);
    assert.deepEqual(codes(), [`error PSO_LAYER_DATABASE ${M}/services/orders.service.ts`], line);
  }
  put(`${M}/services/orders.service.ts`, "export class OrdersService {}\n");
  put(`${M}/controllers/orders.controller.ts`, `import { OrdersRepository } from "../repositories/orders.repository";\nexport class OrdersController {}\n`);
  assert.deepEqual(codes(), [`error PSO_LAYER_DATABASE ${M}/controllers/orders.controller.ts`]);
  put(`${M}/controllers/orders.controller.ts`, "export class OrdersController {}\n");
  put(`${M}/controllers/refunds.controller.ts`, "export class RefundsController {}\n");
  put(`${M}/services/order.entity.ts`, "export class OrderEntity {}\n");
  put("src/modules/billing/MODULE.pso.ts", "export class BillingModule {}\n");
  assert.deepEqual(codes().sort(), [`error PSO_MISPLACED_RESOURCE ${M}/services/order.entity.ts`, "warning PSO_MODULE_UNLISTED src/modules/billing/MODULE.pso.ts", `warning PSO_MODULE_UNLISTED ${M}/controllers/refunds.controller.ts`]);
});

test("pso validate reports a NestJS service, and dev:token --service signs the scopes of its controllers", async () => {
  const ws = await services(), file = join(ws.root, "services", "catalog", "src", "modules", "products", "services", "products.service.ts"), original = readFileSync(file, "utf8");
  assert.match(await ws.ok("validate"), /catalog: \d+ resource/);
  writeFileSync(file, `import { DataSource } from "typeorm";\n${original}`);
  try {
    const r = await pso(ws.root, "validate");
    assert.equal(r.code, 1);
    assert.match(r.out + r.err, /PSO_LAYER_DATABASE services\/catalog\/src\/modules\/products\/services\/products\.service\.ts/);
  } finally { writeFileSync(file, original); }
  assert.deepEqual((JSON.parse(await ws.ok("dev:token", "--service", "catalog", "--json")) as { scopes: string[] }).scopes, ["products:read", "products:write"]);
});

test("code shown on the NestJS pages is the generated code of a service named catalog, line for line and in order", async () => {
  const svc = join((await services()).root, "services", "catalog"), docs = join(import.meta.dirname, "..", "docs", "backends", "nestjs");
  const norm = (l: string): string => l.trim().replace(/\s+/g, " ");
  const problems: string[] = [];
  let checked = 0;
  for (const page of readdirSync(docs)) {
    // a block titled with exactly a path of the service is that file; "(abridged)" and prose titles are not checked
    for (const m of text(docs, page).replaceAll("\r\n", "\n").matchAll(/```[a-z]+ (?:icon="[a-z]+" )?title="((?:src|tests|migrations)\/[\w./-]+)"[^\n]*\n([\s\S]*?)\n```/g)) {
      const file = m[1]!, body = m[2]!;
      if (!existsSync(join(svc, file))) { problems.push(`${page}: ${file} is not a generated file`); continue; }
      const real = text(svc, file).replaceAll("\r\n", "\n").split("\n").map(norm);
      let i = 0;
      for (const line of body.split("\n").map(norm).filter((l) => l !== "" && l !== "// ...")) {
        const k = real.findIndex((l, n) => n >= i && l === line);
        if (k < 0) { problems.push(`${page}: ${file}: "${line}" is not in the generated file (or out of order)`); break; }
        i = k + 1;
      }
      checked++;
    }
  }
  assert.deepEqual(problems, []);
  assert.ok(checked >= 6, `checked ${checked} code blocks`);
});
