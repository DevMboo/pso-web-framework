import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkspaceConfig } from "@pso/core";
import { generate } from "../src/deploy-templates.ts";
import { pso, tmp } from "./helpers.ts";

const dirs: string[] = [];
after(() => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* OS reaps temp */ } } });
const json = async (cwd: string, ...a: string[]) => { const r = await pso(cwd, ...a, "--json"); return { code: r.code, out: r.out ? JSON.parse(r.out) : null, err: r.err }; };

test("deploy:init + deploy:validate: four targets, hardened defaults, and every policy violation is caught", { timeout: 120_000 }, async () => {
  const base = tmp("pso-deploy-"); dirs.push(base);
  mkdirSync(base, { recursive: true });
  assert.equal((await pso(base, "init")).code, 0);
  assert.equal((await pso(base, "create", "orchestrator", "gateway", "--structure", "legacy")).code, 0);
  assert.equal((await pso(base, "create", "service", "orders", "--structure", "legacy", "--runtime", "spring-boot")).code, 0);

  assert.equal((await pso(base, "deploy:init")).code, 1, "a target is required");
  assert.equal((await pso(base, "deploy:init", "--target", "heroku")).code, 1);
  assert.equal((await pso(base, "deploy:init", "--target", "kubernetes", "--tag", "latest")).code, 1, "mutable tags are refused");
  assert.equal((await pso(base, "deploy:validate")).code, 1, "nothing generated yet");

  for (const t of ["kubernetes", "ecs", "container-apps", "cloud-run"]) {
    const r = await json(base, "deploy:init", "--target", t, "--registry", "registry.example.com/pso", "--tag", "1.2.3");
    assert.equal(r.code, 0, `${t}: ${r.err}`);
  }
  assert.equal((await pso(base, "deploy:init", "--target", "kubernetes", "--registry", "other.example.com", "--tag", "1.2.3")).code, 1, "an edited/different file is a conflict, never silently overwritten");

  const v = await json(base, "deploy:validate");
  assert.equal(v.code, 0, JSON.stringify(v.out?.errors));
  assert.equal(v.out.errors.length, 0);
  assert.ok(v.out.warnings.every((w: { rule: string }) => w.rule === "placeholder"), "only unfilled placeholders remain");
  assert.match(v.out.note, /no cloud account was contacted/);
  assert.equal((await pso(base, "deploy:validate", "--strict")).code, 1, "--strict fails while CHANGE_ME values remain");

  // generated content: hardened, secrets only referenced, orchestrator is the single public entry
  const k8s = readFileSync(join(base, "deploy", "kubernetes", "orders.yaml"), "utf8");
  assert.match(k8s, /^      labels:\n        app\.kubernetes\.io\/name: orders\n        app\.kubernetes\.io\/part-of: pso$/m, "the pod labels are under `labels:` (the API server refuses them anywhere else)");
  assert.match(k8s, /name: PSO_JWT_ALGORITHMS, valueFrom/, "every setting of the ConfigMap reaches the container");
  for (const s of ["runAsNonRoot: true", "readOnlyRootFilesystem: true", "allowPrivilegeEscalation: false", "drop: [ALL]", "RuntimeDefault", "automountServiceAccountToken: false", "image: registry.example.com/pso/orders:1.2.3", "kind: NetworkPolicy", "/actuator/health"]) assert.ok(k8s.includes(s), `kubernetes: ${s}`);
  assert.match(readFileSync(join(base, "deploy", "kubernetes", "namespace.yaml"), "utf8"), /pod-security\.kubernetes\.io\/enforce: restricted/);
  const gw = readFileSync(join(base, "deploy", "kubernetes", "gateway.yaml"), "utf8");
  assert.match(gw, /PSO_UPSTREAM_ORDERS/); assert.match(gw, /\/health\/ready/);
  // a restart is decided by the process alone: an outage of Redis takes the orchestrator out of the traffic and restarts nothing
  assert.match(gw, /readinessProbe:\n +httpGet: \{ path: \/health\/ready,[\s\S]*livenessProbe:\n +httpGet: \{ path: \/health\/live,/); assert.match(k8s, /livenessProbe:\n +httpGet: \{ path: \/actuator\/health,/);
  assert.match(readFileSync(join(base, "deploy", "container-apps", "gateway.yaml"), "utf8"), /type: Readiness, httpGet: \{ path: \/health\/ready,[\s\S]*type: Liveness, httpGet: \{ path: \/health\/live,/);
  assert.match(readFileSync(join(base, "deploy", "cloud-run", "gateway.service.yaml"), "utf8"), /startupProbe:\n +httpGet: \{ path: \/health\/ready \}[\s\S]*livenessProbe:\n +httpGet: \{ path: \/health\/live \}/);
  // the workspace file is not in the image: without the prefix every call to the service is a 404
  for (const f of ["kubernetes/gateway.yaml", "ecs/gateway.taskdef.json", "container-apps/gateway.yaml", "cloud-run/gateway.service.yaml"]) assert.match(readFileSync(join(base, "deploy", ...f.split("/")), "utf8"), /name"?: "?PSO_UPSTREAM_ORDERS_PREFIX"?,\s*"?value"?: "\/orders"/, f);
  for (const text of [k8s, gw]) { assert.match(text, /^      terminationGracePeriodSeconds: 35$/m); assert.match(text, /^          lifecycle:.*\n            preStop: \{ exec: \{ command: \[sleep, "5"\] \} \}$/m); }
  const task = JSON.parse(readFileSync(join(base, "deploy", "ecs", "orders.taskdef.json"), "utf8"));
  assert.equal(task.containerDefinitions[0].readonlyRootFilesystem, true); assert.equal(task.containerDefinitions[0].user, "10001");
  assert.ok(task.containerDefinitions[0].secrets.every((s: { valueFrom: string }) => s.valueFrom.startsWith("arn:aws:secretsmanager")));
  assert.match(readFileSync(join(base, "deploy", "container-apps", "orders.yaml"), "utf8"), /external: false/);
  assert.match(readFileSync(join(base, "deploy", "container-apps", "gateway.yaml"), "utf8"), /external: true/);
  assert.match(readFileSync(join(base, "deploy", "cloud-run", "orders.service.yaml"), "utf8"), /ingress: internal/);

  // violations
  const edit = (rel: string, f: (s: string) => string) => { const p = join(base, "deploy", ...rel.split("/")); writeFileSync(p, f(readFileSync(p, "utf8"))); return p; };
  const rules = async (): Promise<string[]> => ((await json(base, "deploy:validate")).out.errors as Array<{ rule: string }>).map((e) => e.rule);
  const undo = (p: string, original: string) => writeFileSync(p, original);
  const cases: Array<[string, string, (s: string) => string, string]> = [
    ["kubernetes/orders.yaml", "image-tag", (s) => s.replace("orders:1.2.3", "orders:latest"), "image-tag"],
    ["kubernetes/orders.yaml", "pod-labels", (s) => s.replace(/^ {8}(app\.kubernetes\.io\/.*)$/gm, "      $1"), "pod-labels"], // what deploy:init wrote before 0.3.2
    ["kubernetes/orders.yaml", "read-only-rootfs", (s) => s.replace("readOnlyRootFilesystem: true", "readOnlyRootFilesystem: false"), "read-only-rootfs"],
    ["kubernetes/orders.yaml", "run-as-non-root", (s) => s.replace("runAsNonRoot: true", "runAsNonRoot: false"), "run-as-non-root"],
    ["kubernetes/orders.yaml", "host-access", (s) => s.replace("      containers:", "      hostNetwork: true\n      containers:"), "host-access"],
    ["kubernetes/orders.yaml", "resource-limits", (s) => s.replace(/limits:.*\n/, "\n"), "resource-limits"],
    ["kubernetes/orders.yaml", "inline-secret", (s) => s + "# password: hunter2hunter2hunter2\n", "inline-secret"],
    ["ecs/orders.taskdef.json", "run-as-non-root", (s) => s.replace('"user": "10001"', '"user": "root"'), "run-as-non-root"],
    ["ecs/orders.taskdef.json", "inline-secret", (s) => s.replace('"environment": [', '"environment": [{"name":"DB_PASSWORD","value":"x"},'), "inline-secret"],
    ["container-apps/gateway.yaml", "tls", (s) => s.replace("allowInsecure: false", "allowInsecure: true"), "tls"],
    ["cloud-run/orders.service.yaml", "probes", (s) => s.replace(/startupProbe:|livenessProbe:/g, "x:"), "probes"],
  ];
  for (const [rel, , mutate, rule] of cases) {
    const p = join(base, "deploy", ...rel.split("/")), original = readFileSync(p, "utf8");
    edit(rel, mutate);
    const found = await rules();
    undo(p, original);
    assert.ok(found.includes(rule), `${rel}: expected rule ${rule}, got ${found.join(",") || "none"}`);
  }
  assert.equal((await pso(base, "deploy:validate")).code, 0, "restored files validate again");
});

test("create service --port: explicit, validated and unique within the workspace", async () => {
  const base = tmp("pso-port-"); dirs.push(base);
  assert.equal((await pso(base, "init")).code, 0);
  const ok = await pso(base, "create", "service", "a", "--structure", "legacy", "--port", "45123");
  assert.equal(ok.code, 0, ok.err);
  assert.equal(JSON.parse(readFileSync(join(base, "pso.workspace.json"), "utf8")).services[0].port, 45123);
  assert.equal((await pso(base, "create", "service", "b", "--structure", "legacy", "--port", "45123")).code, 1, "already used in this workspace");
  for (const bad of ["80", "70000", "abc", "8081x"]) assert.equal((await pso(base, "create", "service", "c", "--structure", "legacy", "--port", bad)).code, 1, bad);
  assert.equal(JSON.parse(readFileSync(join(base, "pso.workspace.json"), "utf8")).services.length, 1);
});

test("deploy:init: the prefix a service applies and the one the orchestrator adds are the same, for every runtime", () => {
  const svc = (name: string, runtime: string, port: number, extra: object = {}) => ({ name, path: `services/${name}`, runtime, role: "service", port, ...extra });
  const ws = { schemaVersion: 1, name: "shop", services: [svc("gateway", "node", 3000, { role: "orchestrator" }), svc("users-service", "spring-boot", 8081), svc("stock", "fastapi", 8082, { prefix: "/v1/stock" }), svc("bare", "rust", 8083, { prefix: "" }), svc("tools", "node", 8084)] } as unknown as WorkspaceConfig;
  const env = (target: "kubernetes" | "ecs", file: string): Record<string, string> => {
    const text = generate(target, ws, { registry: "r.example.com", tag: "1.0.0" })[file]!;
    return target === "ecs" ? Object.fromEntries(JSON.parse(text).containerDefinitions[0].environment.map((e: { name: string; value: string }) => [e.name, e.value])) : Object.fromEntries([...text.matchAll(/- \{ name: (\w+), value: "(.*?)" \}/g)].map((m) => [m[1], m[2]]));
  };
  for (const [target, ext] of [["kubernetes", "yaml"], ["ecs", "taskdef.json"]] as const) {
    const gw = env(target, `gateway.${ext}`);
    assert.equal(gw["PSO_UPSTREAM_USERS_SERVICE_PREFIX"], "/users"); assert.equal(gw["PSO_UPSTREAM_STOCK_PREFIX"], "/v1/stock");
    assert.ok(!("PSO_UPSTREAM_BARE_PREFIX" in gw) && !("PSO_UPSTREAM_TOOLS_PREFIX" in gw), "no prefix, no variable");
    assert.equal(env(target, `stock.${ext}`)["PSO_SERVICE_PREFIX"], "/v1/stock"); assert.equal(env(target, `stock.${ext}`)["PSO_SERVICE_NAME"], "stock");
    assert.equal(env(target, `bare.${ext}`)["PSO_SERVICE_PREFIX"], "/");
    assert.ok(!("PSO_SERVICE_PREFIX" in env(target, `users-service.${ext}`)), "a Spring service has its prefix in application.yml");
  }
});
