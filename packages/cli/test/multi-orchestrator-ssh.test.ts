import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import { orchestratorIsolation, type WorkspaceConfig } from "@pso/core";
import { Cloud, LocalStore, MemoryCredentialProvider, type DeploymentDecl } from "@pso/deploy";
import { setCloudFactory, setInput, defaultInput } from "../src/commands-cloud.ts";
import { LinuxTarget, SYSTEMD_IMAGE, dockerAvailable } from "../../deploy/test/target.ts";
import { prepare, pso, tmp } from "./helpers.ts";
// @ts-expect-error plain ESM script shared with the other dispatch tests
import { ownedBroker } from "../../../support/scripts/dispatch-brokers.mjs";

/**
 * Two generated orchestrators published over SSH to one Linux server (a disposable container with systemd, nginx and sshd), each as its own
 * deployment with its own domain, next to the service they share. Everything goes through the public `pso` commands.
 */
const skip = !dockerAvailable(SYSTEMD_IMAGE) && `Docker image ${SYSTEMD_IMAGE} is not available`;
const T = new LinuxTarget(SYSTEMD_IMAGE);
const base = tmp("pso-multi-ssh-"), root = join(base, "shop"), art = join(base, "artifacts");
const keys = await generateKeyPair("ES256");
const cloud = new Cloud({ store: new LocalStore(mkdtempSync(join(tmpdir(), "pso-multi-home-"))), creds: new MemoryCredentialProvider() });
let redis: { name: string; remove(): void } | undefined, redisUrl = "", ws: WorkspaceConfig;
const run = async (...a: string[]) => pso(root, ...a);
const ok = async (...a: string[]) => { const r = await run(...a); assert.equal(r.code, 0, `pso ${a.join(" ")}\n${r.out}${r.err}`); return r.out; };
const sh = (cmd: string, args: string[], cwd: string) => { const r = spawnSync(cmd, args, { cwd, encoding: "utf8", windowsHide: true }); assert.equal(r.status, 0, `${cmd} ${args.join(" ")}\n${r.stdout}${r.stderr}`); };

const get = (host: string, path: string, token?: string): Promise<{ status: number; body: string }> => new Promise((res, rej) => {
  const r = request({ host: "127.0.0.1", port: T.httpPort, path, headers: { host, ...(token ? { authorization: `Bearer ${token}` } : {}) }, agent: false, timeout: 8000 }, (x) => { let b = ""; x.on("data", (d) => (b += d)); x.on("end", () => res({ status: x.statusCode!, body: b })); });
  r.on("timeout", () => r.destroy(new Error("timeout"))); r.on("error", rej); r.end();
});
const token = (sub = "dev") => new SignJWT({ scope: "products:read" }).setProtectedHeader({ alg: "ES256" }).setIssuer("https://idp.test").setAudience("shop").setSubject(sub).setIssuedAt().setExpirationTime("30m").sign(keys.privateKey);
const user = (cmd: string) => T.sh(`export XDG_RUNTIME_DIR=/run/user/$(id -u); ${cmd}`, "pso").out.trim();
const pid = (app: string) => user(`systemctl --user list-units --plain --no-legend 'pso-${app}-*' | awk '/active running/ {print $1}' | head -1 | xargs -r -I{} systemctl --user show {} -p MainPID --value`);

const GW = "gateway.shop.test", BO = "backoffice.shop.test";
const declaration = (name: string, artifact: string, domain: string, service: object): DeploymentDecl => ({
  name, environment: "testing", connection: { provider: "ssh", credentials: "srv" }, source: { provider: "artifact", path: join(art, artifact) }, runtime: { supervisor: "systemd", restart: "on-failure" },
  service: { name: "app", runtime: "node", shutdownGraceSeconds: 10, resources: { memoryMb: 128 }, ...service } as DeploymentDecl["service"],
  strategy: { type: "blue-green", proxy: "nginx", rollback: true, drainSeconds: 1, retention: { keep: 3 } }, proxy: { nginx: { domains: [domain], listen: { http: 8080 } } },
});
const orchestrator = (name: string, domain: string, artifact = `${name}.tgz`): DeploymentDecl => declaration(name, artifact, domain, { start: ["node", "dist/main.js"], health: { readyPath: "/health/ready", timeoutSeconds: 60 }, route: { path: "/" }, env: {
  PSO_UPSTREAM_CATALOG: "127.0.0.1:8101", PSO_JWT_ISSUER: "https://idp.test", PSO_JWT_AUDIENCE: "shop", PSO_JWT_PUBLIC_KEY_FILE: "public.pem", PSO_JWT_ALGORITHMS: "ES256",
  RATE_LIMIT_PROVIDER: "redis", RATE_LIMIT_REDIS_URL: redisUrl, RATE_LIMIT_PER_MINUTE: "3000", ...orchestratorIsolation(ws, name) } });
const declare = (d: DeploymentDecl, file = d.name) => writeFileSync(join(root, "deploy", `${file}.deployment.pso.ts`), `import { defineDeployment } from "@pso/deploy";\nexport default defineDeployment(${JSON.stringify(d, null, 2)});\n`);

before(async () => {
  if (skip) return;
  const at = (n: string) => join(root, ws.services.find((s) => s.name === n)!.path);
  assert.equal((await pso(base, "create", "workspace", "shop")).code, 0);
  await ok("create", "orchestrator", "gateway", "--runtime", "pso"); await ok("create", "orchestrator", "backoffice", "--runtime", "pso"); await ok("create", "service", "catalog");
  await ok("make:resource", "stock", "--service", "catalog", "--orchestrator", "backoffice", "--public");
  ws = JSON.parse(readFileSync(join(root, "pso.workspace.json"), "utf8")) as WorkspaceConfig;
  mkdirSync(art); mkdirSync(join(root, "deploy"), { recursive: true });
  const pack = join(import.meta.dirname, "../../deploy/test/fixtures/real-pso/package-gateway.mjs");
  for (const n of ["gateway", "backoffice"]) {
    const pj = join(at(n), "package.json"), j = JSON.parse(readFileSync(pj, "utf8")) as { dependencies: Record<string, string> };
    j.dependencies["ioredis"] = "^5.4.1"; writeFileSync(pj, JSON.stringify(j, null, 2));
    prepare(at(n));
    sh(process.execPath, [pack, root, art, `${n}.tgz`, at(n)], base);
    for (const v of ["", "-v2"]) { // the public key travels with the release; v2 differs in one file
      writeFileSync(join(art, `${n}-stage`, "public.pem"), await exportSPKI(keys.publicKey)); writeFileSync(join(art, `${n}-stage`, "RELEASE"), `${n}${v}`);
      sh("tar", ["-czf", `${n}${v}.tgz`, "-C", `${n}-stage`, "."], art);
    }
  }
  mkdirSync(join(art, "catalog-stage")); // a small stand-in for the Spring service
  writeFileSync(join(art, "catalog-stage", "server.mjs"), `import { createServer } from "node:http";
createServer((q, r) => { r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify({ items: [{ id: "1", sku: q.headers.authorization ? "with-token" : "anonymous", name: q.url, price: 1, active: true }], page: 0, size: 20, totalItems: 1, totalPages: 1 })); }).listen(Number(process.env.PORT), "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));\n`);
  sh("tar", ["-czf", "catalog.tgz", "-C", "catalog-stage", "."], art);

  const r = await ownedBroker("redis") as { name: string; remove(): void }; redis = r;
  redisUrl = `redis://${spawnSync("docker", ["inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", r.name], { encoding: "utf8" }).stdout.trim()}:6379`;
  await T.exclusive(); T.start(); await T.waitSsh(60_000);
  setInput({ ...defaultInput, interactive: false, confirm: async () => false }); setCloudFactory(() => cloud);
  const fp = cloud.hostKeys("127.0.0.1", T.sshPort).find((k) => k.type === "ed25519")!.fingerprint;
  await ok("connection:add", "srv", "--host", "127.0.0.1", "--port", String(T.sshPort), "--user", "pso", "--key", T.keyFile, "--accept-host-key", fp);
  await ok("agent:install", "srv", "--mode", "development", "--environment", "testing", "--yes");
  const admin = await cloud.with("srv", (c) => c.call<{ adminScript: string }>("provision.plan", {}));
  assert.equal(T.shStdin(admin.adminScript).code, 0);
}, { timeout: 60 * 60_000 }); // waits for another test that holds the systemd target
after(() => { setCloudFactory(() => new Cloud()); setInput(defaultInput); if (!skip) { T.stop(); redis?.remove(); } rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); });

test("both are published on one server, each on its own domain, sharing one service", { skip, timeout: 600_000 }, async () => {
  declare(declaration("catalog", "catalog.tgz", "catalog.internal.test", { runtime: "command", start: ["node", "server.mjs"], health: { readyPath: "/", timeoutSeconds: 30 }, internalPort: 8101 }));
  declare(orchestrator("gateway", GW)); declare(orchestrator("backoffice", BO));
  await ok("pipeline:validate");
  // three deployments target the environment "testing": it is never guessed which one is meant
  const guess = await run("release:deploy", "testing", "--yes");
  assert.equal(guess.code !== 0, true); assert.match(guess.err, /more than one declaration targets "testing"/); assert.match(guess.out + guess.err, /Name the deployment .*gateway/);
  for (const n of ["catalog", "gateway", "backoffice"]) await ok("release:deploy", n, "--yes");

  const t = await token();
  for (const host of [GW, BO]) {
    assert.equal((await get(host, "/health/ready")).status, 200, host);
    assert.equal((await get(host, "/products")).status, 401, `${host}: no token`);
    const r = await get(host, "/products", t); assert.equal(r.status, 200, r.body); assert.match(r.body, /with-token/, "the same token is valid on both and reaches the service");
  }
  assert.equal((await get(BO, "/stock")).status, 200); assert.equal((await get(GW, "/stock")).status, 404, "a route of the other orchestrator");
  assert.ok(pid("gateway") && pid("backoffice") && pid("catalog"), "three systemd units");
  const names = spawnSync("docker", ["exec", redis!.name, "redis-cli", "keys", "*"], { encoding: "utf8" }).stdout;
  assert.match(names, /^pso:rl:backoffice:/m); assert.match(names, /^pso:rl:(?!backoffice:)/m);
});

test("one is updated and rolled back under traffic: the other is not restarted and no request fails on either", { skip, timeout: 600_000 }, async () => {
  const before = { gw: pid("gateway"), bo: pid("backoffice") }, t = await token("load"), bad: string[] = []; let n = 0, running = true;
  const load = [GW, BO].map(async (h) => { while (running) { try { const r = await get(h, "/products", t); n++; if (r.status !== 200) bad.push(`${h} ${r.status}`); } catch (e) { bad.push(`${h} ${(e as Error).message}`); } await new Promise((r) => setTimeout(r, 60)); } });
  try {
    declare(orchestrator("backoffice", BO, "backoffice-v2.tgz"));
    await ok("release:deploy", "backoffice", "--yes");
    const updated = pid("backoffice"); assert.notEqual(updated, before.bo, "backoffice was replaced");
    await ok("release:rollback", "backoffice", "--yes");
    assert.notEqual(pid("backoffice"), updated);
  } finally { running = false; await Promise.all(load); }
  assert.ok(n > 20, `${n} requests`); assert.deepEqual(bad, [], `${bad.length} of ${n} failed`);
  assert.equal(pid("gateway"), before.gw, "gateway kept running");
});

test("two orchestrators can never take each other's address", { skip, timeout: 600_000 }, async () => {
  // the same domain in another deployment: nginx would only warn and serve one of them, whichever file it reads first
  declare(orchestrator("backoffice", GW));
  const plan = await run("release:plan", "backoffice");
  assert.match(plan.out + plan.err, new RegExp(`already serves ${GW}`), "the plan names the conflict");
  assert.notEqual((await run("release:deploy", "backoffice", "--yes")).code, 0);
  assert.equal((await get(GW, "/stock")).status, 404, "gateway still answers on its domain");
  // both in one deployment with the same path: one nginx server cannot hold it
  const both = orchestrator("pair", "pair.shop.test"); const s = both.service!; delete both.service;
  declare({ ...both, services: [{ ...s, name: "gateway" }, { ...s, name: "backoffice" }] });
  const v = await run("pipeline:validate", "pair");
  assert.notEqual(v.code, 0, v.out); assert.match(v.out + v.err, /"gateway" and "backoffice" have the same route/);
  rmSync(join(root, "deploy", "pair.deployment.pso.ts"));
});
