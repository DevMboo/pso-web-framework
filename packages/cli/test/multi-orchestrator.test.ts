import { publicApis } from "../src/orchestrators.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadWorkspace } from "@pso/core";
import { pso, tmp, read } from "./helpers.ts";
import { compose, ciWorkflow } from "../src/docker-templates.ts";
import { kubernetes } from "../src/deploy-templates.ts";
import { modulesOf, routesOf, securityOf, graph, frontendOf } from "../src/studio-data.ts";

// 0.3.2: a workspace may have any number of orchestrators. Reading commands cover all of them; writing commands never guess.
const base = tmp("pso-multi-orch-");
after(() => { try { rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* OS reaps temp */ } });
const ws = join(base, "shop");
const ok = async (...a: string[]) => { const r = await pso(ws, ...a); assert.equal(r.code, 0, `${a.join(" ")}\n${r.out}${r.err}`); return r.out; };
const orch = (n: string, ...p: string[]) => join(ws, "orchestrators", n, ...p);
const config = () => loadWorkspace(ws).config!;

test("several orchestrators", { timeout: 240_000 }, async (t) => {
  assert.equal((await pso(base, "create", "workspace", "shop")).code, 0);
  await ok("create", "orchestrator", "gateway", "--runtime", "pso");
  await ok("create", "orchestrator", "backoffice", "--runtime", "pso");
  await ok("create", "orchestrator", "partners", "--runtime", "pso", "--template", "empty");
  await ok("create", "service", "catalog");

  await t.test("each is registered on its own port and the workspace is valid; a new CRUD service is bound in every one that waited for it", async () => {
    assert.deepEqual(config().services.filter((s) => s.role === "orchestrator").map((s) => [s.name, s.port]), [["gateway", 3000], ["backoffice", 3001], ["partners", 3002]]);
    await ok("validate");
    for (const o of ["gateway", "backoffice"]) assert.match(read(orch(o, "src", "modules", "products", "contracts", "product.contract.ts")), /_SERVICE = "catalog"/, o);
  });

  await t.test("routes:list covers all of them, --orchestrator one, --out needs one", async () => {
    const all = JSON.parse(await ok("routes:list", "--json")) as { routes: Array<{ orchestrator: string }> };
    assert.deepEqual([...new Set(all.routes.map((r) => r.orchestrator))], ["gateway", "backoffice"]);
    const one = JSON.parse(await ok("routes:list", "--orchestrator", "backoffice", "--json")) as { routes: Array<{ orchestrator: string }> };
    assert.deepEqual([...new Set(one.routes.map((r) => r.orchestrator))], ["backoffice"]);
    const out = await pso(ws, "routes:list", "--out", join(base, "r.json"));
    assert.equal(out.code, 1); assert.match(out.err, /3 orchestrators.*--orchestrator/s);
    const unknown = await pso(ws, "routes:list", "--orchestrator", "catalog");
    assert.equal(unknown.code, 1); assert.match(unknown.err, /not an orchestrator/);
  });

  await t.test("make:crud, make:resource and crud:bind write only where they are told", async () => {
    const args = ["make:crud", "order", "--to", "catalog"];
    const guess = await pso(ws, ...args, "--orchestrator");
    assert.equal(guess.code, 1); assert.match(guess.err, /say which one with --orchestrator=<name>/);
    for (const o of ["gateway", "backoffice", "partners"]) assert.ok(!existsSync(orch(o, "src", "modules", "orders")), `${o}: nothing was written`);
    await ok(...args, "--orchestrator=backoffice");
    assert.ok(existsSync(orch("backoffice", "src", "modules", "orders", "MODULE.pso.ts")));
    assert.ok(!existsSync(orch("gateway", "src", "modules", "orders")));
    const both = await pso(ws, "make:resource", "stock", "--service", "catalog");
    assert.equal(both.code, 1); assert.match(both.err, /3 orchestrators/);
    await ok("make:resource", "stock", "--service", "catalog", "--orchestrator", "partners", "--public");
    assert.ok(existsSync(orch("partners", "src", "modules", "stock")));
    await ok("crud:bind", "orders", "--to", "catalog"); // only one orchestrator has the module
    const amb = await pso(ws, "crud:bind", "products", "--to", "catalog");
    assert.equal(amb.code, 1); assert.match(amb.err, /3 orchestrators/);
    await ok("validate");
  });

  await t.test("types, routes:inspect, security and graph name the orchestrator", async () => {
    await ok("types");
    for (const o of ["gateway", "backoffice", "partners"]) assert.match(readFileSync(orch(o, "src", "pso-types.d.ts"), "utf8"), /catalog/, o);
    await ok("types", "--check");
    const amb = await pso(ws, "routes:inspect", "/products");
    assert.equal(amb.code, 1); assert.match(amb.err, /gateway, backoffice/);
    assert.match(JSON.parse(await ok("routes:inspect", "/products", "--orchestrator", "backoffice", "--json")).file, /^orchestrators\/backoffice\//);
    const pol = JSON.parse(await ok("security:policy", "--json")) as { routes: Array<{ orchestrator: string }> };
    assert.deepEqual([...new Set(pol.routes.map((r) => r.orchestrator))], ["gateway", "backoffice", "partners"]);
    const sec = JSON.parse((await pso(ws, "security:check", "--json")).out) as { findings: Array<{ resource: string }> };
    for (const o of ["gateway", "backoffice", "partners"]) assert.ok(sec.findings.some((f) => f.resource.startsWith(`orchestrators/${o}`)), `${o} is checked`);
    const g = JSON.parse(await ok("graph", "--json")) as { routes: Array<{ from: string }> };
    assert.deepEqual([...new Set(g.routes.map((r) => r.from))].sort(), ["backoffice", "gateway", "partners"]);
  });

  await t.test("a frontend talks to one orchestrator; a MEI uses its shell's; contracts come from the right one", async () => {
    const guess = await pso(ws, "create", "fei", "admin");
    assert.equal(guess.code, 1); assert.match(guess.err, /3 orchestrators/);
    await ok("create", "fei", "admin", "--orchestrator", "backoffice");
    await ok("create", "fei", "store", "--orchestrator", "gateway");
    await ok("create", "mei", "orders", "--host", "admin", "--register");
    assert.match(read(ws, "frontends", "modules", "mei-orders", "MEI.pso.ts"), /service: "backoffice"/);
    const wrong = await pso(ws, "create", "mei", "x", "--host", "admin", "--orchestrator", "gateway");
    assert.equal(wrong.code, 1); assert.match(wrong.err, /fei-admin talks to the orchestrator "backoffice"/);
    await ok("frontend:validate");
    const c = JSON.parse(await ok("frontend:contracts", "--json")) as { orchestrators: Array<{ orchestrator: string; updated: string[] }> };
    assert.deepEqual(c.orchestrators.map((x) => [x.orchestrator, x.updated]), [["gateway", ["fei-store"]], ["backoffice", ["fei-admin", "mei-orders"]]]);
    const gen = (p: string) => read(ws, "frontends", ...p.split("/"), "src", "models", "contract.generated.ts");
    assert.match(gen("fei-admin"), /\/orders/); assert.doesNotMatch(gen("fei-store"), /\/orders/);
    assert.ok(existsSync(join(ws, "shared", "contracts", "orchestrator.contract.json")) && existsSync(join(ws, "shared", "contracts", "orchestrator.backoffice.contract.json")));
    await ok("frontend:contracts", "--check");
    assert.doesNotMatch(await ok("frontend:validate"), /CONTRACT_STALE/);
  });

  await t.test("Studio reads all of them", async () => {
    const c = config();
    assert.deepEqual([...new Set(routesOf(ws, c).map((r) => r.orchestrator))], ["gateway", "backoffice", "partners"]);
    const m = modulesOf(ws, c);
    assert.deepEqual(m.orchestrators, ["gateway", "backoffice", "partners"]);
    assert.equal(m.modules.filter((x) => x.dir === "products").length, 2);
    assert.deepEqual(securityOf(ws, c, "development").authentications.map((a) => a["orchestrator"]), ["gateway", "backoffice", "partners"]);
    assert.ok(graph(ws, c).routes.some((e) => e.from === "partners" && e.to === "catalog"));
    const f = await frontendOf(ws, c);
    assert.ok(f.contract!.projects.every((p) => p.version === p.current), JSON.stringify(f.contract));
  });

  await t.test("deployment files: Compose, CI and Kubernetes carry each orchestrator", () => {
    const c = config();
    const yml = compose(c);
    assert.match(yml, /127\.0\.0\.1:3000:3000/); assert.match(yml, /127\.0\.0\.1:3001:3001/);
    assert.match(yml, /PSO_CHANNELS_REDIS_PREFIX: "pso:channels:backoffice"/);
    assert.match(ciWorkflow(c), /^ {2}orchestrator:$/m); assert.match(ciWorkflow(c), /^ {2}orchestrator-backoffice:$/m);
    const policy = kubernetes(c, { registry: "r", tag: "1" })["catalog.yaml"]!;
    for (const o of ["gateway", "backoffice", "partners"]) assert.match(policy, new RegExp(`app\\.kubernetes\\.io/name: ${o}`), `${o} may reach catalog`);
  });

  await t.test("docker:init refuses a service whose TLS only some orchestrators configure", async () => {
    writeFileSync(orch("gateway", "pso.config.json"), JSON.stringify({ http: { upstreams: { catalog: { tls: { enabled: true } } } } }));
    const r = await pso(ws, "docker:init", "--dry-run");
    assert.equal(r.code, 1); assert.match(r.err, /configure TLS for "catalog" differently/);
  });
});

test("the API address of every orchestrator is shown, the primary first; without one, the API host alone", () => {
  const api = { host: "api.x", origin: "https://api.x" }, bo = { host: "backoffice.x", origin: "https://backoffice.x" };
  const t = { api, orchestrators: [{ name: "gateway", api }, { name: "backoffice", api: bo }] } as unknown as Parameters<typeof publicApis>[0];
  assert.deepEqual(publicApis(t), [{ orchestrator: "gateway", ...api }, { orchestrator: "backoffice", ...bo }]);
  assert.deepEqual(publicApis({ ...t, orchestrators: [] }), [{ orchestrator: null, ...api }]);
});
