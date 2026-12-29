import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { orchestratorIsolation, type WorkspaceConfig } from "@pso/core";
import { startDev } from "../src/dev.ts";
import { linkModules, pso, tmp, unusedPort } from "./helpers.ts";

/**
 * Two generated orchestrators of one workspace, compiled and running together under `pso dev`: each answers on its own port, both reach
 * the same service, each has only its own routes, and one development token is valid on both.
 */
const CATALOG = `const http = require("node:http");
http.createServer((q, r) => { r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify({ items: [{ id: "1", sku: q.headers.authorization ? "with-token" : "anonymous", name: q.url, price: 1, active: true }], page: 0, size: 20, totalItems: 1, totalPages: 1 })); }).listen(Number(process.env.PORT), "127.0.0.1");
`;

test("two orchestrators run together under pso dev", { timeout: 300_000 }, async () => {
  const base = tmp("pso-multi-live-"); const root = join(base, "shop");
  const ok = async (cwd: string, ...a: string[]) => { const r = await pso(cwd, ...a); assert.equal(r.code, 0, `${a.join(" ")}\n${r.out}${r.err}`); return r.out; };
  await ok(base, "create", "workspace", "shop");
  await ok(root, "create", "orchestrator", "gateway", "--runtime", "pso");
  await ok(root, "create", "orchestrator", "backoffice", "--runtime", "pso");
  await ok(root, "create", "service", "catalog");
  await ok(root, "make:resource", "stock", "--service", "catalog", "--orchestrator", "backoffice", "--public");

  // free ports, and a small stand-in for the Spring service
  const file = join(root, "pso.workspace.json");
  const config = JSON.parse(readFileSync(file, "utf8")) as WorkspaceConfig;
  for (const s of config.services) s.port = await unusedPort();
  const catalog = config.services.find((s) => s.name === "catalog")!;
  writeFileSync(join(root, catalog.path, "service.cjs"), CATALOG);
  Object.assign(catalog, { runtime: "node", health: "/", dev: { command: [process.execPath, "service.cjs"] } }); delete catalog.db;
  writeFileSync(file, JSON.stringify(config, null, 2));
  for (const n of ["gateway", "backoffice"]) linkModules(join(root, config.services.find((s) => s.name === n)!.path));

  const lines: string[] = [];
  const session = await startDev({ root, config, devIdentity: true, readyTimeoutMs: 120_000, log: (l) => lines.push(l), env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "PSO_ENV")) });
  try {
    const url = (n: string, p: string) => `http://127.0.0.1:${config.services.find((s) => s.name === n)!.port}${p}`;
    const token = (await ok(root, "dev:token", "--scopes", "products:read")).trim();
    for (const n of ["gateway", "backoffice"]) {
      assert.equal((await fetch(url(n, "/health/live"))).status, 200, `${n}\n${lines.join("\n")}`);
      assert.equal((await fetch(url(n, "/products"))).status, 401, `${n}: guarded`);
      const r = await fetch(url(n, "/products"), { headers: { authorization: `Bearer ${token}` } });
      assert.equal(r.status, 200, `${n}: ${await r.clone().text()}`);
      const seen = await r.json() as { items: Array<{ sku: string; name: string }> };
      assert.match(seen.items[0]!.name, /\/products/); assert.equal(seen.items[0]!.sku, "with-token", "the service receives the caller's token");
    }
    assert.equal((await fetch(url("backoffice", "/stock"))).status, 200, "its own route");
    assert.equal((await fetch(url("gateway", "/stock"))).status, 404, "a route of the other orchestrator does not exist here");
  } finally { await session.stop(); }
  assert.deepEqual(orchestratorIsolation(config, "gateway"), {});
  assert.deepEqual(orchestratorIsolation(config, "backoffice"), { PSO_CHANNELS_REDIS_PREFIX: "pso:channels:backoffice", RATE_LIMIT_PREFIX: "pso:rl:backoffice:" });
});
