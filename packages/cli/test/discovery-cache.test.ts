import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { closeDiscoveryCache, memoFile, openDiscoveryCache } from "@pso/core";
import { DISCOVERY_CACHE_PATH } from "../src/main.ts";

/**
 * Incremental discovery: per-file memo of what the static analysers extract (see packages/core/src/file-memo.ts). The results with
 * the cache must be byte-identical to a full run, before and after edits, renames and deletions. Real files, real CLI runs.
 */

const BIN = join(resolve(import.meta.dirname, ".."), "bin", "pso.js");
const cli = (cwd: string, args: string[], env: Record<string, string> = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", env: { ...process.env, PSO_NO_CACHE: "", ...env } });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
};
const OLD = new Date("2024-01-01T00:00:00Z");
/** sets every file of a tree to an old modification time, so that the cache answers from size + mtime alone (no read, no hash) */
function backdate(dir: string): void {
  for (const n of readdirSync(dir)) {
    if (n === "node_modules" || n === ".pso") continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) backdate(p); else utimesSync(p, OLD, OLD);
  }
}
const cacheFile = (ws: string) => join(ws, ...DISCOVERY_CACHE_PATH.split("/"));

test("memoFile: hits without reading on an unchanged old file, re-hashes a touched one, re-parses a changed one, and drops deleted files", () => {
  const ws = mkdtempSync(join(tmpdir(), "pso-memo-"));
  const a = join(ws, "a.ts"), b = join(ws, "b.ts");
  writeFileSync(a, "alpha"); writeFileSync(b, "beta");
  utimesSync(a, OLD, OLD); utimesSync(b, OLD, OLD);
  let calls = 0;
  const parse = (t: string) => { calls++; return { upper: t.toUpperCase(), len: t.length }; };
  const session = (parts = ["v1", "ws"]) => { openDiscoveryCache(ws, parts, { file: cacheFile(ws) }); const r = [memoFile("test@1", a, parse), memoFile("test@1", b, parse)]; const stats = closeDiscoveryCache()!; return { r, stats }; };

  const first = session();
  assert.deepEqual(first.r, [{ upper: "ALPHA", len: 5 }, { upper: "BETA", len: 4 }]);
  assert.deepEqual([first.stats.parsed, first.stats.hits, calls], [2, 0, 2]);
  const second = session();
  assert.deepEqual(second.r, first.r);
  assert.deepEqual([second.stats.hits, second.stats.parsed, calls], [2, 0, 2], "unchanged files are not parsed (nor read) again");

  utimesSync(a, new Date(), new Date()); // touched, same content
  const touched = session();
  assert.deepEqual([touched.stats.rehashed, touched.stats.parsed, calls], [1, 0, 2], "a new mtime with the same content is confirmed by hash, not parsed");

  writeFileSync(a, "ALPHA!"); // changed
  const changed = session();
  assert.deepEqual(changed.r[0], { upper: "ALPHA!", len: 6 });
  assert.deepEqual([changed.stats.parsed, calls], [1, 3]);

  writeFileSync(b, "BETA"); // same size, new mtime (inside the racy window): re-hashed and re-parsed
  assert.deepEqual(session().r[1], { upper: "BETA", len: 4 });

  const versioned = session(["v2", "ws"]); // another PSO version (or workspace file): the whole cache is discarded
  assert.equal(versioned.stats.parsed, 2);

  rmSync(b);
  openDiscoveryCache(ws, ["v2", "ws"], { file: cacheFile(ws) }); memoFile("test@1", a, parse); closeDiscoveryCache();
  const keys = Object.keys((JSON.parse(readFileSync(cacheFile(ws), "utf8")) as { entries: Record<string, unknown> }).entries);
  assert.deepEqual(keys, ["test@1\u0000a.ts"], "the entry of a deleted file is dropped; keys are workspace-relative");
});

function sampleWorkspace(): { ws: string; gw: string } {
  const base = mkdtempSync(join(tmpdir(), "pso-dcache-"));
  const env = { PSO_NO_CACHE: "1" };
  assert.equal(cli(base, ["create", "workspace", "ws"], env).code, 0);
  const ws = join(base, "ws");
  for (const args of [["create", "orchestrator", "gateway", "--runtime", "pso"], ["create", "service", "catalog"], ["create", "fei", "shop"]]) { const r = cli(ws, args, env); assert.equal(r.code, 0, r.err); }
  const gw = join(ws, "orchestrators", "gateway");
  for (const m of ["orders", "billing"]) {
    for (const args of [["make:module", m], ["make:controller", m], ["make:route", m, "list", "--method", "GET", "--path", `/${m}`, "--guard", "jwt", "--scopes", `${m}:read`], ["make:route", m, "create", "--method", "POST", "--path", `/${m}`, "--guard", "jwt", "--scopes", `${m}:write`]]) {
      const r = cli(gw, args, env);
      assert.equal(r.code, 0, `${args.join(" ")}: ${r.out}${r.err}`);
    }
  }
  return { ws, gw };
}

/** what the analysers produce, as the user sees it */
const snapshot = (ws: string, env: Record<string, string>) => [["validate", "--json"], ["routes:list", "--json"], ["inspect", "--service", "catalog", "--json"], ["dispatch:inspect", "--json"], ["frontend:validate", "--json"], ["frontend:contracts", "--check", "--json"]].map((args) => { const r = cli(ws, args, env); return `${args.join(" ")} -> ${r.code}\n${r.out}${r.err}`; }).join("\n");

test("incremental and full discovery give byte-identical results, before and after edits, renames and deletions", () => {
  const { ws, gw } = sampleWorkspace();
  backdate(ws);
  assert.equal(existsSync(cacheFile(ws)), false);
  const full = () => snapshot(ws, { PSO_NO_CACHE: "1" });
  const incremental = () => snapshot(ws, {});
  const check = (label: string) => { const f = full(); assert.equal(incremental(), f, `${label}: cold or warm cache`); assert.equal(incremental(), f, `${label}: warm cache`); };

  check("generated workspace");
  assert.equal(existsSync(cacheFile(ws)), true, "the cache is written under .infra/work/cache");
  assert.equal(DISCOVERY_CACHE_PATH, ".infra/work/cache/discovery.json");
  assert.ok(existsSync(join(ws, ".infra", "work", "README.md")) && existsSync(join(ws, ".infra", ".gitignore")), "local work state, kept out of Git by the .infra/ allow-list");
  const entries = Object.keys((JSON.parse(readFileSync(cacheFile(ws), "utf8")) as { entries: Record<string, unknown> }).entries);
  for (const k of ["http.routes@1\u0000orchestrators/gateway/src/modules/orders/routes/ROUTES.pso.ts", "http.module@1:routes/ROUTES.pso\u0000orchestrators/gateway/src/modules/orders/MODULE.pso.ts", "core.spring-app@1\u0000services/catalog/src/main/java/com/pso/catalog/Application.java"]) assert.ok(entries.includes(k), `${k} in ${entries.join(", ")}`);

  // edit: a new route through the generator, then a hand edit of the same size
  assert.equal(cli(gw, ["make:route", "orders", "remove", "--method", "DELETE", "--path", "/orders/:id", "--guard", "jwt", "--scopes", "orders:write"], { PSO_NO_CACHE: "1" }).code, 0);
  check("after make:route");
  const routes = join(gw, "src", "modules", "billing", "routes", "ROUTES.pso.ts");
  const text = readFileSync(routes, "utf8");
  assert.ok(text.includes("billing:read"));
  writeFileSync(routes, text.replace("billing:read", "billing:look"));
  check("after a same-size edit");

  // a DTO class added to an existing file (the frontend contract reads it)
  const dto = join(gw, "src", "modules", "products", "dto", "request", "create-product.dto.ts");
  writeFileSync(dto, readFileSync(dto, "utf8") + "\n@Dto()\nexport class ExtraRequest {\n  @Required() code!: string;\n}\n");
  check("after a DTO edit");

  // rename: a controller file moves (its class stays declared)
  const ctl = join(gw, "src", "modules", "orders", "controllers");
  const name = readdirSync(ctl).find((n) => n.endsWith(".controller.ts"))!;
  renameSync(join(ctl, name), join(ctl, `renamed-${name}`));
  check("after a rename");

  // deletion: a whole module, and a broken declaration
  rmSync(join(gw, "src", "modules", "billing"), { recursive: true });
  writeFileSync(join(gw, "src", "modules", "orders", "MODULE.pso.ts"), "export default 42;\n");
  check("after a deletion and a broken module");
  assert.equal(cli(ws, ["validate"]).code, 1, "the broken module is reported with the cache too");
});

test("the cache is really used, and invalidated by the workspace file (configuration, plugin set); --no-cache and PSO_NO_CACHE bypass it", () => {
  const { ws, gw } = sampleWorkspace();
  backdate(ws);
  assert.equal(cli(ws, ["validate", "--no-cache"]).code, 0);
  assert.equal(cli(ws, ["validate"], { PSO_NO_CACHE: "1" }).code, 0);
  assert.equal(existsSync(cacheFile(ws)), false, "--no-cache and PSO_NO_CACHE=1 neither read nor write the cache");
  const real = cli(ws, ["routes:list", "--json"]).out;
  assert.match(real, /"id": "orders\.list"/);

  // tamper with the cached value of an unchanged file: the next run answers from the cache, which proves the file was not parsed again
  const c = JSON.parse(readFileSync(cacheFile(ws), "utf8")) as { entries: Record<string, { value: { routes: Array<{ path: string }> } }> };
  const key = "http.routes@1\u0000orchestrators/gateway/src/modules/orders/routes/ROUTES.pso.ts";
  c.entries[key]!.value.routes[0]!.path = "/from-the-cache";
  writeFileSync(cacheFile(ws), JSON.stringify(c));
  assert.match(cli(ws, ["routes:list", "--json"]).out, /"path": "\/from-the-cache"/);
  assert.equal(cli(ws, ["routes:list", "--json"], { PSO_NO_CACHE: "1" }).out, real, "the escape hatch parses everything");

  // a change of the workspace file (configuration, plugins) discards the whole cache
  const wsFile = join(ws, "pso.workspace.json");
  const cfg = JSON.parse(readFileSync(wsFile, "utf8")) as Record<string, unknown>;
  cfg["config"] = { http: { limits: { maxBodyBytes: 2097152 } } };
  writeFileSync(wsFile, JSON.stringify(cfg, null, 2) + "\n");
  assert.doesNotMatch(cli(ws, ["routes:list", "--json"]).out, /from-the-cache/);

  // a corrupt cache file is ignored and rewritten
  writeFileSync(cacheFile(ws), "{not json");
  assert.equal(cli(ws, ["routes:list", "--json"]).out, cli(ws, ["routes:list", "--json"], { PSO_NO_CACHE: "1" }).out);
  assert.doesNotThrow(() => JSON.parse(readFileSync(cacheFile(ws), "utf8")));
  void gw;
});

test("a workspace without .infra/ (flat 0.1 layout) keeps no cache, and no command creates .infra/ for it", () => {
  const base = mkdtempSync(join(tmpdir(), "pso-dcache-flat-"));
  assert.equal(cli(base, ["create", "workspace", "flat", "--layout", "flat"]).code, 0);
  const ws = join(base, "flat");
  assert.equal(cli(ws, ["create", "orchestrator", "gateway", "--runtime", "pso"]).code, 0);
  assert.equal(cli(ws, ["validate"]).code, 0);
  assert.equal(cli(ws, ["routes:list"]).code, 0);
  assert.equal(existsSync(join(ws, ".infra")), false);
  assert.equal(existsSync(join(ws, ".pso", "cache")), false);
});
