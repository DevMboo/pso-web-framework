import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Cloud, LocalStore, MemoryCredentialProvider, type DeploymentDecl } from "@pso/deploy";
import { setCloudFactory, setInput, defaultInput } from "../src/commands-cloud.ts";
import { npmInvocation } from "../src/proc.ts";
import { LinuxTarget, SYSTEMD_IMAGE, dockerAvailable } from "../../deploy/test/target.ts";
import { pso, tmp } from "./helpers.ts";
// @ts-expect-error plain ESM script shared with the other dispatch tests
import { ownedBroker } from "../../../support/scripts/dispatch-brokers.mjs";

/**
 * A generated orchestrator published over SSH to a Linux server: a disposable container with systemd, nginx, sshd and PostgreSQL, no
 * container runtime inside. Everything is what the generators write: the gateway with the reference CRUD and its own installed packages, the
 * Spring service it calls, and the public `pso` commands. The same requirements for every framework. Slow the first time (Maven and npm).
 */
export async function serverSuite({ framework, create = [], testPackage }: { framework: string; create?: string[]; testPackage: string }): Promise<void> {
  const skip = !dockerAvailable(SYSTEMD_IMAGE) && `Docker image ${SYSTEMD_IMAGE} is not available`;
  const T = new LinuxTarget(SYSTEMD_IMAGE);
  const base = tmp(`pso-${framework}-ssh-`), root = join(base, "shop"), art = join(base, "artifacts"), gwDir = join(root, "orchestrators", "gateway");
  const keys = await generateKeyPair("ES256", { extractable: true });
  const cloud = new Cloud({ store: new LocalStore(mkdtempSync(join(tmpdir(), `pso-${framework}-home-`))), creds: new MemoryCredentialProvider() });
  const dbPassword = randomBytes(12).toString("hex");
  let redis: { name: string; remove(): void } | undefined, redisUrl = "";
  const run = async (...a: string[]) => pso(root, ...a);
  const ok = async (...a: string[]) => { const r = await run(...a); assert.equal(r.code, 0, `pso ${a.join(" ")}\n${r.out}${r.err}`); return r.out; };
  const sh = (cmd: string, args: string[], cwd: string) => { const r = spawnSync(cmd, args, { cwd, encoding: "utf8", windowsHide: true }); assert.equal(r.status, 0, `${cmd} ${args.join(" ")}\n${r.stdout}${r.stderr}`); };

  const HOST = "shop.test";
  interface Answer { status: number; body: string; headers: Record<string, string | string[] | undefined> }
  const call = (method: string, path: string, token?: string, body?: unknown): Promise<Answer> => new Promise((res, rej) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const r = request({ host: "127.0.0.1", port: T.httpPort, path, method, headers: { host: HOST, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(text ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) } : {}) }, agent: false, timeout: 10_000 },
      (x) => { let b = ""; x.on("data", (d) => (b += d)); x.on("end", () => res({ status: x.statusCode!, body: b, headers: x.headers })); });
    r.on("timeout", () => r.destroy(new Error("timeout"))); r.on("error", rej); r.end(text);
  });
  const token = (scope: string, sub = "dev", audience = "shop") => new SignJWT({ scope }).setProtectedHeader({ alg: "ES256", kid: "k1" }).setIssuer("https://idp.test").setAudience(audience).setSubject(sub).setIssuedAt().setExpirationTime("30m").sign(keys.privateKey);
  const user = (cmd: string) => T.sh(`export XDG_RUNTIME_DIR=/run/user/$(id -u); ${cmd}`, "pso").out.trim();
  const pid = (app: string) => user(`systemctl --user list-units --plain --no-legend 'pso-${app}-*' | awk '/active running/ {print $1}' | head -1 | xargs -r -I{} systemctl --user show {} -p MainPID --value`);

  const jwt = { PSO_JWT_ISSUER: "https://idp.test", PSO_JWT_AUDIENCE: "shop", PSO_JWT_JWKS_URI: "http://127.0.0.1:8099/jwks.json", PSO_JWT_ALGORITHMS: "ES256" };
  const declaration = (name: string, artifact: string, service: object, rest: object = {}): DeploymentDecl => ({
    name, environment: "testing", connection: { provider: "ssh", credentials: "srv" }, source: { provider: "artifact", path: join(art, artifact) }, runtime: { supervisor: "systemd", restart: "on-failure" },
    service: { name: "app", shutdownGraceSeconds: 15, ...service } as DeploymentDecl["service"],
    strategy: { type: "blue-green", proxy: "nginx", rollback: true, drainSeconds: 2, retention: { keep: 3 } }, proxy: { nginx: { domains: [name === "gateway" ? HOST : `${name}.internal.test`], listen: { http: 8080 } } }, ...rest,
  });
  const gateway = (artifact: string): DeploymentDecl => declaration("gateway", artifact, { runtime: "node", start: ["node", "dist/main.js"], health: { readyPath: "/health/ready", timeoutSeconds: 60 }, route: { path: "/" }, requires: { node: ">=24" }, resources: { memoryMb: 192 },
    env: { ...jwt, PSO_UPSTREAM_CATALOG: "127.0.0.1:8101", PSO_UPSTREAM_CATALOG_PREFIX: "/catalog", RATE_LIMIT_PROVIDER: "redis", RATE_LIMIT_REDIS_URL: redisUrl, RATE_LIMIT_PER_MINUTE: "3000" } });
  const declare = (d: DeploymentDecl) => writeFileSync(join(root, "deploy", `${d.name}.deployment.pso.ts`), `import { defineDeployment } from "@pso/deploy";\nexport default defineDeployment(${JSON.stringify(d, null, 2)});\n`);
  const tar = (name: string, dir: string) => sh("tar", ["-czf", `${name}.tgz`, "-C", dir, "."], art);

  before(async () => {
    if (skip) return;
    assert.equal((await pso(base, "create", "workspace", "shop")).code, 0);
    await ok("create", "service", "catalog"); await ok("create", "orchestrator", "gateway", ...create); // bound to the catalog
    assert.match(readFileSync(join(root, "pso.workspace.json"), "utf8"), new RegExp(`"framework": "${framework}"`));
    mkdirSync(art); mkdirSync(join(root, "deploy"), { recursive: true });
    const pj = join(gwDir, "package.json"), j = JSON.parse(readFileSync(pj, "utf8")) as { dependencies: Record<string, string> };
    j.dependencies["ioredis"] = "^5.4.1"; writeFileSync(pj, JSON.stringify(j, null, 2));
    await ok("docker:init", "--vendor"); // the framework packages travel with the project
    await ok("build");
    // what is published: the compiled project and its production dependencies, installed on their own
    const stage = join(art, "gateway"); mkdirSync(stage);
    for (const f of ["dist", "vendor", "package.json", ".npmrc"]) cpSync(join(gwDir, f), join(stage, f), { recursive: true });
    const npm = npmInvocation("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"]); sh(npm.command, npm.args, stage);
    assert.ok(!existsSync(join(stage, "node_modules", "typescript")) && !existsSync(join(stage, "node_modules", ...testPackage.split("/"))), "no development package on the server");
    assert.deepEqual(readdirSync(join(stage, "node_modules"), { recursive: true }).map(String).filter((f) => f.endsWith(".node")), [], "no binary of this machine's platform");
    tar("gateway", "gateway");
    writeFileSync(join(stage, "RELEASE"), "v2"); tar("gateway-v2", "gateway");
    const main = readFileSync(join(stage, "dist", "main.js"), "utf8");
    writeFileSync(join(stage, "dist", "main.js"), `throw new Error("broken release");\n${main}`); tar("gateway-broken", "gateway");
    mkdirSync(join(art, "catalog")); const jars = join(root, "services", "catalog", "target");
    cpSync(join(jars, readdirSync(jars).find((f) => /^catalog-[\d.]+\.jar$/.test(f))!), join(art, "catalog", "app.jar")); tar("catalog", "catalog");
    mkdirSync(join(art, "jwks")); const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "ES256", use: "sig" };
    writeFileSync(join(art, "jwks", "server.mjs"), `import { createServer } from "node:http";\nconst keys = ${JSON.stringify(JSON.stringify({ keys: [jwk] }))};\ncreateServer((q, r) => { r.writeHead(200, { "content-type": "application/json" }); r.end(keys); }).listen(8099, "127.0.0.1");\nprocess.on("SIGTERM", () => process.exit(0));\n`);
    tar("jwks", "jwks");

    const r = await ownedBroker("redis") as { name: string; remove(): void }; redis = r;
    redisUrl = `redis://${spawnSync("docker", ["inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", r.name], { encoding: "utf8" }).stdout.trim()}:6379`;
    await T.exclusive(); T.start(); await T.waitSsh(60_000);
    setInput({ ...defaultInput, interactive: false, confirm: async () => false }); setCloudFactory(() => cloud);
    const fp = cloud.hostKeys("127.0.0.1", T.sshPort).find((k) => k.type === "ed25519")!.fingerprint;
    await ok("connection:add", "srv", "--host", "127.0.0.1", "--port", String(T.sshPort), "--user", "pso", "--key", T.keyFile, "--accept-host-key", fp);
    await ok("agent:install", "srv", "--mode", "development", "--environment", "testing", "--yes");
    const admin = await cloud.with("srv", (c) => c.call<{ adminScript: string }>("provision.plan", {}));
    assert.equal(T.shStdin(admin.adminScript).code, 0);
    for (let i = 0; i < 30 && T.sh("pg_isready -q").code !== 0; i++) await new Promise((x) => setTimeout(x, 1000));
    assert.equal(T.shStdin(`su postgres -c "psql -v ON_ERROR_STOP=1" <<'SQL'\nCREATE ROLE catalog LOGIN PASSWORD '${dbPassword}'; CREATE DATABASE catalog OWNER catalog;\nSQL\n`).code, 0);
    await cloud.with("srv", (c) => c.call("secret.set", { name: "catalog-db-password", value: dbPassword }));
  }, { timeout: 60 * 60_000 }); // waits for another test that holds the systemd target
  after(() => { setCloudFactory(() => new Cloud()); setInput(defaultInput); if (!skip) { T.stop(); redis?.remove(); } rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); });

  test(`the generated ${framework} orchestrator and its Spring service are published on a server and start under systemd`, { skip, timeout: 900_000 }, async () => {
    declare(declaration("jwks", "jwks.tgz", { runtime: "command", start: ["node", "server.mjs"], port: 8099, health: { readyPath: "/jwks.json", timeoutSeconds: 30 } }, { strategy: { type: "recreate", proxy: "none", downtimeAcknowledged: true, rollback: true }, proxy: undefined }));
    declare(declaration("catalog", "catalog.tgz", { runtime: "java", start: ["java", "-Xmx256m", "-XX:+UseSerialGC", "-jar", "app.jar"], health: { readyPath: "/actuator/health", timeoutSeconds: 150 }, internalPort: 8101, requires: { java: ">=21" }, resources: { memoryMb: 512 },
      env: { ...jwt, SPRING_PROFILES_ACTIVE: "staging", PSO_RATE_LIMIT_PER_MINUTE: "6000", DB_URL: "jdbc:postgresql://127.0.0.1:5432/catalog", DB_USER: "catalog" }, secrets: { DB_PASSWORD: "catalog-db-password" } }));
    declare(gateway("gateway.tgz"));
    await ok("pipeline:validate");
    for (const n of ["jwks", "catalog", "gateway"]) await ok("release:deploy", n, "--yes");
    assert.equal((await call("GET", "/health/ready")).status, 200);
    assert.ok(pid("gateway") && pid("catalog"), "both run as systemd units");
    assert.equal(user(`ps -o user= -p ${pid("gateway")}`), "pso", "the process belongs to the unprivileged deployment user");
  });

  test("requests through nginx: 401, 403, 400, 404 and the reference CRUD down to PostgreSQL", { skip, timeout: 300_000 }, async () => {
    const problem = (r: Answer, status: number) => { assert.equal(r.status, status, r.body); assert.match(String(r.headers["content-type"]), /application\/problem\+json/); assert.equal((JSON.parse(r.body) as { status: number }).status, status); };
    problem(await call("GET", "/products"), 401);
    problem(await call("GET", "/products", await token("products:read", "dev", "another-api")), 401);
    problem(await call("GET", "/products", await token("other:read")), 403);
    const rw = await token("products:read products:write");
    problem(await call("POST", "/products", rw, { sku: "x", unknown: 1 }), 400);
    problem(await call("GET", "/not-declared", rw), 404);
    problem(await call("GET", "/products/00000000-0000-4000-8000-000000000000", rw), 404);
    const made = await call("POST", "/products", rw, { sku: "KB-100", name: "Keyboard", price: "49.90" });
    assert.equal(made.status, 201, made.body); const id = (JSON.parse(made.body) as { id: string }).id;
    problem(await call("POST", "/products", rw, { sku: "KB-100", name: "Keyboard", price: "49.90" }), 409);
    assert.equal((await call("PUT", `/products/${id}`, rw, { sku: "KB-100", name: "Keyboard 2", price: "59.90", active: true })).status, 200);
    assert.match((await call("GET", "/products", rw)).body, /Keyboard 2/);
    assert.equal(T.sh(`su postgres -c "psql -At -d catalog -c \\"select name from products where sku='KB-100'\\""`).out.trim(), "Keyboard 2", "the row is in PostgreSQL");
    assert.equal(T.sh("curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8101/catalog/products").out.trim(), "401", "the service validates the token itself");
    assert.match(spawnSync("docker", ["exec", redis!.name, "redis-cli", "keys", "*"], { encoding: "utf8" }).stdout, /^pso:rl:/m, "the rate limit is counted in Redis");
  });

  test("update, broken release and rollback under traffic: no request fails and the service is not restarted", { skip, timeout: 900_000 }, async () => {
    const first = pid("gateway"), service = pid("catalog"), t = await token("products:read", "load"), bad: string[] = []; let n = 0, running = true;
    const load = [0, 1].map(async () => { while (running) { try { const r = await call("GET", "/products", t); n++; if (r.status !== 200) bad.push(String(r.status)); } catch (e) { bad.push((e as Error).message); } await new Promise((r) => setTimeout(r, 80)); } });
    try {
      declare(gateway("gateway-v2.tgz")); await ok("release:deploy", "gateway", "--yes");
      const second = pid("gateway"); assert.ok(second && second !== first, "the new release replaced the first one");
      declare(gateway("gateway-broken.tgz"));
      assert.notEqual((await run("release:deploy", "gateway", "--yes")).code, 0, "a release that does not start is refused");
      assert.equal(pid("gateway"), second, "the running release was not touched");
      await ok("release:rollback", "gateway", "--yes"); assert.notEqual(pid("gateway"), second);
    } finally { running = false; await Promise.all(load); }
    assert.ok(n > 20, `${n} requests`); assert.deepEqual(bad, [], `${bad.length} of ${n} failed`);
    assert.equal(pid("catalog"), service, "the service kept running");
  });

  test("systemd starts the orchestrator again after a crash, and its log has the requests and no token", { skip, timeout: 120_000 }, async () => {
    const before = pid("gateway"), t = await token("products:read"); user(`kill -9 ${before}`);
    let status = 0; for (let i = 0; i < 60 && status !== 200; i++) { await new Promise((r) => setTimeout(r, 500)); status = (await call("GET", "/products", t).catch(() => ({ status: 0 }))).status; }
    assert.equal(status, 200); assert.notEqual(pid("gateway"), before);
    const log = await ok("release:logs", "gateway", "--service", "app");
    assert.match(log, /status=9\/KILL[\s\S]*--- application output ---/, "the crash is in the systemd events");
    assert.match(log, /"path":"\/products"/, "requests are logged as JSON"); assert.ok(!log.includes(t) && !log.includes("Bearer ey"), "and never with the token");
  });
}
