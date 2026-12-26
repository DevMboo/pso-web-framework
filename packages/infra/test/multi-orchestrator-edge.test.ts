import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { apply, compose, edgeImage, environmentCa, ensureEdgeImage, localResolution, netRequest, plan, type EngineHooks, type FrontendInfo } from "../src/index.ts";

/**
 * Two orchestrators behind the real edge image, with the configuration and the certificates the engine generates. Each stand-in serves
 * TLS with its orchestrator's own certificate, so the edge's verification of the upstream name is exercised too.
 */
const docker = (...a: string[]) => spawnSync("docker", a, { encoding: "utf8", timeout: 120_000, windowsHide: true });
const dockerOk = docker("info", "--format", "{{.ServerVersion}}").status === 0;
const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const fei = (name: string, port: number, orchestrator: string): FrontendInfo => ({ name, port, authentication: "jwt", microfrontends: [], scopes: [], orchestrator, orchestratorBasePath: "/api", routes: [] });
/** Answers "<name> <path> <host> <upgrade>". */
const stub = (name: string, listen: string) => `server { listen ${listen}; server_name _; ${listen.includes("ssl") ? "ssl_certificate /run/pso/tls/tls.crt; ssl_certificate_key /run/pso/tls/tls.key;" : ""} location / { default_type text/plain; return 200 "${name} $request_uri $http_host [$http_upgrade]"; } }\n`;

test("the real edge sends each host to its own orchestrator, and one that is down does not affect the other", { skip: dockerOk ? false : "Docker is not available", timeout: 300_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "pso-edge-multi-")); dirs.push(root);
  const orch = (name: string, port: number) => ({ name, path: name, runtime: "node", role: "orchestrator", port });
  writeFileSync(join(root, "pso.workspace.json"), JSON.stringify({ schemaVersion: 1, name: "shop", services: [orch("gateway", 3000), orch("backoffice", 3001)] }));
  for (const n of ["gateway", "backoffice", "stubs"]) mkdirSync(join(root, n));
  writeFileSync(join(root, "pso.infra.json"), JSON.stringify({ schemaVersion: 1, defaultEnvironment: "local", environments: { local: { kind: "development", domain: "pso.localhost", runtime: "docker", httpsPort: 8443 } }, identity: { provider: "pso-dev" } }));
  const hooks: EngineHooks = { frontends: () => ({ frontends: [fei("fei-shop", 4200, "gateway"), fei("fei-admin", 4300, "backoffice")], scopes: [] }) };
  apply(root, { hooks });
  const t = plan(root, undefined, hooks).topology;

  const tag = edgeImage().tag; await ensureEdgeImage(tag);
  const container = (name: string, conf: string, certs?: string, extra: string[] = []) => [
    `  ${name}:`, `    image: "${tag}"`, '    pull_policy: "never"', '    user: "101:101"', "    read_only: true",
    '    tmpfs: ["/tmp:mode=1777", "/var/cache/nginx:mode=1777", "/var/run:mode=1777"]',
    `    volumes: ["${conf}:/etc/nginx/conf.d/default.conf:ro"${certs ? `, "./.infra/certs/local/${certs}:/run/pso/tls:ro"` : ""}]`, ...extra,
  ];
  for (const [name, listen] of [["gateway", "3000 ssl"], ["backoffice", "3001 ssl"], ["fei-shop", "8080"], ["fei-admin", "8080"]] as const)
    writeFileSync(join(root, "stubs", `${name}.conf`), stub(name, listen) + "server { listen 127.0.0.1:8081; location = /health { return 200 ok; } }\n");
  const file = join(root, "multi.compose.yml"), project = `pso-edge-multi-${randomBytes(3).toString("hex")}`;
  writeFileSync(file, ["services:",
    ...container("edge", "./.infra/nginx/local/edge.conf", "edge", ['    ports: ["127.0.0.1::8443"]']),
    ...container("gateway", "./stubs/gateway.conf", "gateway"), ...container("backoffice", "./stubs/backoffice.conf", "backoffice"),
    ...container("fei-shop", "./stubs/fei-shop.conf"), ...container("fei-admin", "./stubs/fei-admin.conf"), ""].join("\n"));
  const dc = (...a: string[]) => docker("compose", "-f", file, "-p", project, ...a);
  const log: string[] = [];
  try {
    assert.equal(await compose({ root, file, project }, ["up", "-d", "--wait"], { onLine: (l) => log.push(l) }), 0, log.join("\n"));
    const port = Number(/:(\d+)\s*$/m.exec(dc("port", "edge", "8443").stdout)![1]);
    const resolve = Object.fromEntries(Object.keys(localResolution(t)).map((h) => [h, "127.0.0.1"]));
    const get = async (host: string, path: string, headers: Record<string, string> = {}) => {
      const r = await netRequest({ url: `https://${host}.pso.localhost:${port}${path}`, resolve, ca: environmentCa(root, t), headers, timeoutMs: 15_000 });
      return { status: r.status, body: r.body.toString() };
    };
    const answers = async (host: string, path: string, by: string) => { const r = await get(host, path); assert.equal(r.status, 200, `${host}${path}: ${r.body}`); assert.ok(r.body.startsWith(`${by} `), `${host}${path} answered by "${r.body}"`); return r.body; };
    // the shells, and the orchestrator behind each one's /api and /channels
    await answers("shop", "/", "fei-shop"); await answers("admin", "/", "fei-admin");
    await answers("shop", "/api/orders", "gateway"); await answers("admin", "/api/orders", "backoffice");
    await answers("shop", "/channels", "gateway"); await answers("admin", "/channels", "backoffice");
    // the public API hosts (their name is in the edge certificate: netRequest verifies it)
    assert.match(await answers("api", "/orders?x=1", "gateway"), /^gateway \/orders\?x=1 api\.pso\.localhost/);
    assert.match(await answers("backoffice", "/orders?x=1", "backoffice"), /^backoffice \/orders\?x=1 backoffice\.pso\.localhost/);
    // one orchestrator down: its hosts get a gateway problem, the other keeps answering
    assert.equal(dc("stop", "-t", "1", "backoffice").status, 0);
    for (const [h, p] of [["admin", "/api/orders"], ["backoffice", "/orders"]] as const) { const r = await get(h, p, { accept: "application/json" }); assert.ok([502, 503, 504].includes(r.status), `${h}: ${r.status} ${r.body}`); }
    await answers("shop", "/api/orders", "gateway"); await answers("api", "/orders", "gateway"); await answers("admin", "/", "fei-admin");
  } finally { dc("down", "--remove-orphans", "-t", "1"); }
});
