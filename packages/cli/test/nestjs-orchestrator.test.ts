import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadWorkspace, ORCHESTRATOR_RUNTIMES, ORCHESTRATORS, validateWorkspaceShape } from "@pso/core";
import { run } from "../src/main.ts";
import { vendorFramework } from "../src/vendor.ts";
import { buildContract } from "../src/frontend-contracts.ts";
import { analyzeOrchestrator, routeRows } from "../src/http-static.ts";

// `pso create orchestrator` makes a NestJS orchestrator; --runtime pso, the original one. Both follow MODULE.pso.ts and ROUTES.pso.ts.
let base: string, root: string, gw: string;
async function pso(cwd: string, ...args: string[]): Promise<{ code: number; out: string }> {
  let out = "";
  const code = await run(args, cwd, (s) => { out += `${s}\n`; }, (s) => { out += `${s}\n`; });
  return { code, out };
}
const read = (dir: string, rel: string): string => readFileSync(join(dir, rel), "utf8");
const services = (): Array<Record<string, unknown>> => (JSON.parse(read(root, "pso.workspace.json")) as { services: Array<Record<string, unknown>> }).services;
/** writes the example module printed in the README of the project */
function exampleModule(dir: string): string[] {
  return [...read(dir, "README.md").matchAll(/^`(src\/[^`]+)`\r?\n\r?\n```ts\r?\n([\s\S]*?)```/gm)].map(([, rel, text]) => {
    mkdirSync(dirname(join(dir, rel!)), { recursive: true });
    writeFileSync(join(dir, rel!), text!);
    return rel!;
  });
}

before(async () => {
  base = mkdtempSync(join(tmpdir(), "pso-nest-cli-"));
  await pso(base, "create", "workspace", "shop");
  root = join(base, "shop"); gw = join(root, "orchestrators", "gateway");
  assert.equal((await pso(root, "create", "service", "catalog", "--template", "empty", "--db", "postgres")).code, 0);
  const r = await pso(root, "create", "orchestrator", "gateway");
  assert.equal(r.code, 0, r.out);
});
after(() => { rmSync(base, { recursive: true, force: true }); });

test("the default orchestrator is NestJS, in the PSO structure, with pinned NestJS versions and nothing of a database", () => {
  assert.deepEqual(services().find((s) => s["name"] === "gateway"), { name: "gateway", path: "orchestrators/gateway", runtime: "node", role: "orchestrator", framework: "nestjs", port: 3000, health: "/health/ready" });
  const pkg = JSON.parse(read(gw, "package.json")) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
  for (const n of ["@nestjs/common", "@nestjs/core", "@nestjs/platform-express"]) assert.equal(pkg.dependencies[n], "12.7.6");
  assert.equal(pkg.devDependencies["@nestjs/testing"], "12.7.6");
  assert.ok(pkg.dependencies["@pso/nestjs"] && !Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).some((n) => /typeorm|prisma|^pg$|@nestjs\/cli/.test(n)));
  for (const f of ["src/main.ts", "src/.app/guards/jwt.guard.ts", "src/modules", "tests/app.test.ts", "tests/security.test.ts", ".npmrc"]) assert.ok(existsSync(join(gw, f)), f);
  for (const f of ["nest-cli.json", "src/app.module.ts", "src/app.controller.ts", "test", "migrations"]) assert.ok(!existsSync(join(gw, f)), f);
  assert.match(read(gw, "src/main.ts"), /startOrchestrator\(\{ appDir: __dirname, port: 3000 \}\)/);
});

test("the module of the README is valid, and its routes are listed with their policy", async () => {
  assert.equal(exampleModule(gw).length, 5);
  const v = await pso(root, "validate");
  assert.equal(v.code, 0, v.out);
  const a = analyzeOrchestrator(gw);
  assert.deepEqual(routeRows(gw, a).map((r) => [r.method, r.path, r.guard, r.scopes, r.service]).filter(([, p]) => String(p).startsWith("/suppliers")), [["POST", "/suppliers", "jwt", ["suppliers:write"], "catalog"], ["GET", "/suppliers/:id", "jwt", ["suppliers:read"], "catalog"]]);
});

test("a declaration that its NestJS controller contradicts is an error, named with the NestJS decorator", async () => {
  const file = join(gw, "src/modules/suppliers/controllers/suppliers.controller.ts"), ok = readFileSync(file, "utf8");
  const broken = async (from: string, to: string, expected: RegExp): Promise<void> => {
    writeFileSync(file, ok.replace(from, to));
    const r = await pso(root, "validate");
    assert.equal(r.code, 1); assert.match(r.out, expected);
  };
  try {
    await broken(`@Controller("suppliers")`, `@Controller("goods")`, /PSO_ROUTE_005[\s\S]*@Controller\("goods"\)/);
    await broken(`@Controller("suppliers")`, ``, /PSO_ROUTE_003[\s\S]*@Controller\("prefix"\)/);
    await broken(`@Get(":id")`, `@Post(":id")`, /PSO_ROUTE_004/);
    await broken(`suppliers: SuppliersProvider) {}`, `suppliers: SuppliersProvider, private readonly d: Upstream) {}`, /Upstream/);
    writeFileSync(file, ok.replace(`@Controller("suppliers")`, `@Controller({ path: "/suppliers" })`));
    assert.equal((await pso(root, "validate")).code, 0, "the object form of @Controller is read too");
  } finally { writeFileSync(file, ok); }
});

test("the reference CRUD waits for a service, is bound to it, and can be bound to another", async () => {
  const c = (): string => read(gw, "src/modules/products/contracts/product.contract.ts");
  assert.match(c(), /PRODUCT_SERVICE = "products"/, "no service serves /products yet");
  assert.match(read(gw, "docs/reference-crud.md"), /`pso create orchestrator gateway` generated/);
  const r = await pso(root, "create", "service", "stock");
  assert.equal(r.code, 0, r.out);
  assert.match(c(), /PRODUCT_SERVICE = "stock"/, "the first service with the CRUD is bound by itself");
  assert.equal((await pso(root, "crud:bind", "products", "--to", "catalog", "--orchestrator", "gateway")).code, 0);
  assert.match(c(), /PRODUCT_SERVICE = "catalog"/);
  assert.match(read(gw, "src/modules/products/routes/ROUTES.pso.ts"), /"catalog"/);
});

test("every generator writes the NestJS form; what it cannot write is refused and changes nothing", async () => {
  const on = ["--service", "gateway"];
  for (const args of [["make:crud", "order", "--service", "catalog", "--orchestrator"], ["make:resource", "customers", "--service", "catalog", "--scopes", "customers:read"], ["make:client", "catalog", ...on, "--module", "customers", "--contract", "customers"],
    ["make:module", "billing", ...on], ["make:controller", "billing", ...on], ["make:service", "billing", ...on], ["make:provider", "tax", "--module", "billing", ...on], ["make:hook", "warm", "--module", "billing", ...on],
    ["make:dto", "billing", "invoice", "--fields", "name:string,total:number", ...on], ["make:mapper", "billing", "invoice", ...on], ["make:contract", "billing", "invoice", ...on],
    ...["guard", "middleware", "filter", "interceptor", "config", "decorator"].map((k) => [`make:${k}`, "extra", ...on]),
    ["make:route", "billing", "list", "--method", "GET", "--path", "/", "--scopes", "billing:read", ...on], ["make:route", "billing", "create", "--method", "POST", "--path", "/", "--scopes", "billing:write", "--dto", "invoice", ...on],
    ["make:route", "billing", "summary", "--method", "GET", "--path", "/summary", "--scopes", "billing:read", "--compose", "catalog", ...on],
    ["make:route", "billing", "replace", "--method", "PUT", "--path", "/:id", "--scopes", "billing:write", "--upstream", "catalog", "--dto", "invoice", ...on]]) {
    const r = await pso(root, ...args);
    assert.equal(r.code, 0, `${args.join(" ")}\n${r.out}`);
  }
  const file = "src/modules/billing/controllers/billing.controller.ts", ctl = read(gw, file);
  assert.match(ctl, /@Body\(\) body: InvoiceDto, @Query\(\) query[\s\S]*relay\(this\.services, "catalog", "PUT", "\/billing\/:id", \{ params: \{ id \}, query, body, credentials: "caller" \}\)/);
  for (const f of ["billing/controllers/billing.controller", "billing/providers/tax.provider", "billing/hooks/warm.hook", "orders/controllers/order.controller", "orders/providers/order.provider", "orders/services/order.service", "customers/providers/catalog-client.provider"]) {
    const t = read(gw, `src/modules/${f}.ts`);
    assert.match(t, /from "@nestjs\/common"/, f);
    assert.doesNotMatch(t, /RestController|\b(Injectable|Param|Body|Query)\b[^}]*\} from "@pso\/http"/, f);
  }
  for (const [args, why] of [[["make:route", "billing", "raw", "--method", "POST", "--path", "/raw", "--scopes", "a:b", ...on], /name the DTO/],
    [["make:resource", "notes", "--service", "catalog", "--method", "POST"], /validates every body with a DTO/]] as const) {
    const r = await pso(root, ...args);
    assert.equal(r.code, 1); assert.match(r.out, why);
  }
  assert.equal(read(gw, file), ctl);
  assert.ok(!existsSync(join(gw, "src/modules/notes")));
  const v = await pso(root, "validate");
  assert.equal(v.code, 0, v.out);
});

test("the NestJS example of the documentation is a valid module", async () => {
  const examples = new URL("../docs/examples/", import.meta.url), users = join(gw, "src/modules/users");
  for (const from of ["users", "users-nestjs"]) cpSync(new URL(from, examples), users, { recursive: true });
  const v = await pso(root, "validate");
  assert.equal(v.code, 0, v.out); // the next test compiles it with the rest of the project
});

test("files, Channels and Dispatch use the same commands as the PSO orchestrator", async () => {
  const on = ["--service", "gateway"];
  for (const args of [["make:dto", "billing", "scan", "--fields", "title:string:min=3,doc:file:mime=application/pdf:size=5MB", ...on],
    ["make:route", "billing", "attach", "--method", "POST", "--path", "/:id/scan", "--scopes", "billing:write", "--upstream", "catalog", "--dto", "scan", ...on],
    ["make:route", "billing", "invoicePdf", "--method", "GET", "--path", "/:id/pdf", "--scopes", "billing:read", "--upstream", "catalog", "--download", "--max-download", "20MB", ...on],
    ["dispatch:install", "redis", ...on], ["make:dispatch-event", "invoices.paid", "--fields", "invoiceId:string,total:number", "--key", "invoiceId", ...on], ["make:dispatch-handler", "invoices.paid", ...on],
    ["make:channel", "billing", "invoice", "--pattern", "invoice.{invoiceId}", "--publisher", "catalog", "--event", "invoice.paid", "--fields", "invoiceId:string", ...on], ["channels:enable", ...on], ["channels:validate", ...on], ["dispatch:validate"], ["channels:contracts"], ["validate"]]) {
    const r = await pso(root, ...args);
    assert.equal(r.code, 0, `${args.join(" ")}\n${r.out}`);
  }
  const ctl = read(gw, "src/modules/billing/controllers/billing.controller.ts");
  assert.match(ctl, /import \{[^}]*\brelay\b[^}]*\brelayDownload\b[^}]*\} from "@pso\/nestjs"/);
  assert.match(ctl, /relay\(this\.services, "catalog", "POST", "\/billing\/:id\/scan", \{ params: \{ id \}, [^\n]*body, credentials: "caller" \}\)/);
  assert.match(ctl, /relayDownload\(this\.services, "catalog", "\/billing\/:id\/pdf", \{ params: \{ id \}, [^\n]*credentials: "caller", maxResponseBytes: 20971520 \}\)/);
  assert.match(read(gw, "src/modules/billing/channels/invoice-access.ts"), /import \{ Injectable \} from "@nestjs\/common"/);
  const deps = (JSON.parse(read(gw, "package.json")) as { dependencies: Record<string, string> }).dependencies;
  for (const d of ["@pso/channels", "@pso/channels-client", "@pso/dispatch", "ioredis"]) assert.ok(deps[d], d); // the client: @pso/channels needs it, and npm would ask the registry for it
  const vendored = vendorFramework(gw).packages.map((p) => p.name); // what the container image receives
  for (const d of ["@pso/channels", "@pso/dispatch"]) assert.ok(vendored.includes(d), d);
});

test("the generated project compiles and its own tests pass", async () => {
  symlinkSync(join(import.meta.dirname, "..", "..", "..", "node_modules"), join(gw, "node_modules"), "junction");
  const go = (...args: string[]) => promisify(execFile)(process.execPath, args, { cwd: gw, env: { ...process.env, NODE_TEST_CONTEXT: undefined } }).then((r) => ({ code: 0, out: r.stdout }), (e: { stdout: string; stderr: string }) => ({ code: 1, out: e.stdout + e.stderr }));
  const [types, own] = await Promise.all([go("node_modules/typescript/bin/tsc", "--noEmit", "-p", "."), go("--import", "@pso/testing/register", "--test", "--test-force-exit", "tests/**/*.test.ts")]);
  assert.equal(types.code, 0, types.out);
  assert.equal(own.code, 0, own.out);
  assert.deepEqual(readdirSync(join(gw, ".test-dist")).filter((n) => n.startsWith("app")), [], "each test file compiled into a folder of its own, removed at the end");
  assert.match(own.out, /GET \/orders\/:id answers the record to a caller with orders:read/);
});

test("the frontend contract has the bodies, responses and scopes of the NestJS controllers, equal to those of the PSO orchestrator", async () => {
  const config = loadWorkspace(root).config, gateway = config.services.find((s) => s.name === "gateway")!;
  const nest = buildContract(root, config, gateway);
  assert.equal(nest.operations.find((o) => o.id === "PUT /billing/:id")?.body, "InvoiceDto");
  assert.equal((await pso(root, "create", "orchestrator", "original", "--runtime", "pso")).code, 0);
  const next = loadWorkspace(root).config, original = buildContract(root, next, next.services.find((s) => s.name === "original")!);
  const products = (c: typeof nest) => c.operations.filter((o) => o.path.startsWith("/products"));
  assert.equal(products(nest).length, 6);
  assert.deepEqual(products(nest), products(original));
  for (const [name, fields] of Object.entries(original.dtos)) assert.deepEqual(nest.dtos[name], fields, name);
});

test("the container is the one the PSO orchestrator has: same user, TLS, mutual TLS to the service, health check; the image build carries the packages", { timeout: 300_000 }, async () => {
  const dir = join(base, "box");
  for (const args of [["create", "workspace", "box"]]) assert.equal((await pso(base, ...args)).code, 0);
  for (const args of [["create", "orchestrator", "aa"], ["create", "orchestrator", "bb", "--runtime", "pso"], ["create", "service", "catalog", "--template", "empty"], ["infra:init", "--runtime", "docker", "--identity", "pso-dev", "--mtls", "catalog"], ["infra:apply"]]) {
    const r = await pso(dir, ...args);
    assert.equal(r.code, 0, `${args.join(" ")}\n${r.out}`);
  }
  const compose = read(dir, ".infra/docker/local/compose.yml").replace(/\r/g, "");
  const container = (name: string): string => new RegExp(`^  "?${name}"?:\\n(?:    .*\\n)+`, "m").exec(compose)?.[0] ?? assert.fail(`${name} is not in the topology`);
  // the second orchestrator of a workspace, whichever it is, has its own names on a shared Redis
  const neutral = (name: string): string => { const text = container(name).replace(/^ +(PSO_CHANNELS_REDIS_PREFIX|RATE_LIMIT_PREFIX): .*\n/gm, ""), port = /PORT"?: "?(\d+)/.exec(text)![1]!; return text.replaceAll(name, "X").replaceAll(port, "0"); };
  assert.match(container("aa"), /user: .*1000:1000/); assert.match(container("aa"), /read_only: true/);
  assert.match(container("aa"), /PSO_UPSTREAM_CATALOG_TLS_CERT_FILE"?: "?\/run\/pso\/client\/tls\.crt/);
  assert.equal(neutral("aa"), neutral("bb"));

  const v = vendorFramework(join(dir, "orchestrators", "aa"));
  for (const n of ["core", "http", "nestjs", "security"]) assert.ok(v.packages.some((p) => p.name === `@pso/${n}`), n);
  // an optional peer survives `npm prune --omit=dev`: a test library named there would be installed in the production image
  const pkg = JSON.parse(read(join(import.meta.dirname, "..", "..", "nestjs"), "package.json")) as { peerDependencies: object };
  assert.ok(!("@nestjs/testing" in pkg.peerDependencies));
});

test("--runtime chooses; an unknown one, and options of the PSO orchestrator only, are refused before anything is written", async () => {
  const count = services().length;
  assert.match((await pso(root, "create", "orchestrator", "b", "--runtime", "nx")).out, /Unsupported orchestrator runtime "nx"[\s\S]*nestjs \(the default\), fastify, pso/);
  assert.match((await pso(root, "create", "orchestrator", "b", "--runtime", "nestjs", "--structure", "legacy")).out, /--structure legacy\) does not exist for a NestJS/);
  assert.equal(services().length, count);
  for (const [name, args] of [["one", ["--runtime", "pso"]], ["two", ["--runtime", "node"]], ["three", ["--structure", "legacy"]]] as const) {
    assert.equal((await pso(root, "create", "orchestrator", name, ...args)).code, 0);
    const decl = services().find((s) => s["name"] === name)!;
    assert.equal(decl["framework"], undefined, "the PSO orchestrator is declared as it always was");
    assert.match(read(root, `${String(decl["path"])}/src/main.ts`), /bootstrap\(/);
  }
  assert.ok(existsSync(join(root, "orchestrators/one/src/modules/products/MODULE.pso.ts")), "--runtime pso keeps the reference CRUD");
  assert.equal((await pso(root, "make:module", "y", "--service", "one")).code, 0, "and its generators, beside a NestJS orchestrator");
});

test("the workspace file: framework belongs to an orchestrator and names a known one; every runtime has a template", () => {
  const ws = (o: object): string[] => validateWorkspaceShape({ schemaVersion: 1, name: "w", services: [{ name: "a", path: "a", runtime: "node", role: "orchestrator", port: 3000, ...o }] }).map((d) => d.message);
  assert.deepEqual(ws({ framework: "nestjs" }), []);
  assert.deepEqual(ws({ framework: "pso", structure: "legacy" }), []);
  assert.match(ws({ framework: "nx" }).join(), /unknown orchestrator framework "nx"/);
  assert.match(ws({ framework: "nestjs", role: "service" }).join(), /framework applies to an orchestrator/);
  assert.match(ws({ framework: "nestjs", structure: "legacy" }).join(), /structure must be "modular"/);
  for (const r of ORCHESTRATOR_RUNTIMES) assert.ok(existsSync(join(import.meta.dirname, "..", "templates", ORCHESTRATORS[r].template, "src", "main.ts")), r);
});
