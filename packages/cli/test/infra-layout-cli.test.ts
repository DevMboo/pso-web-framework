import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildFeiManifest, feiVersions, publishFei, type FeiDefinition } from "@pso/frontend/node";
import { pso, tmp } from "./helpers.ts";
import { PROJECT_RESULTS_RETAIN, REPORT_RETAIN, pruneNewest } from "../src/testing/export.ts";

/**
 * 0.3.1: one infrastructure folder (`pso infra:consolidate`) and bounded growth of what PSO keeps in it (`frontend:prune`, `--retain`).
 * The engine-level rules (allow-list with real Git, references, migrations) are in packages/infra/test/layout.test.ts.
 */
const put = (root: string, rel: string, text = "x\n"): void => { const f = join(root, ...rel.split("/")); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };
const read = (root: string, rel: string): string => readFileSync(join(root, ...rel.split("/")), "utf8");

async function legacyWorkspace(): Promise<string> {
  const base = tmp("pso-consolidate-");
  assert.equal((await pso(base, "create", "workspace", "shop")).code, 0);
  const root = join(base, "shop");
  // what a workspace made before 0.3.1 looks like
  writeFileSync(join(root, ".gitignore"), "node_modules\n# PSO infrastructure (.infra/): key material, secrets, state and generated configuration are never committed\n.infra/\n");
  writeFileSync(join(root, ".infra", ".gitignore"), "*\n");
  put(root, "infra/dispatch/redis.compose.yml", "# Start it with: docker compose -f infra/dispatch/redis.compose.yml up -d\n");
  put(root, "infra/production/host/up.sh", "docker compose -f .infra/docker/production/compose.yml -f infra/production/override.yml up -d\n");
  put(root, "infra/production/override.yml", "services: {}\n");
  put(root, "docs/OPERATIONS.md", "Run `infra/production/host/up.sh` on the host.\n");
  return root;
}

test("infra:consolidate reports without writing; --apply moves PSO's files and fixes the ignore rules; --include-custom --rewrite-references leaves one folder", async () => {
  const root = await legacyWorkspace();
  const report = await pso(root, "infra:consolidate");
  assert.equal(report.code, 0, report.err);
  assert.match(report.out, /will\s+move\s+infra\/dispatch\/redis\.compose\.yml -> \.infra\/dispatch\/redis\.compose\.yml/);
  assert.match(report.out, /report\s+custom\s+infra\/production -> \.infra\/custom\/production/);
  assert.match(report.out, /docs\/OPERATIONS\.md:1/);
  assert.match(report.out, /Nothing was changed: run again with --apply/);
  assert.ok(existsSync(join(root, "infra/dispatch/redis.compose.yml")), "a report writes nothing");

  assert.equal((await pso(root, "infra:consolidate", "--apply")).code, 0);
  assert.ok(existsSync(join(root, ".infra/dispatch/redis.compose.yml")) && !existsSync(join(root, "infra/dispatch")));
  assert.ok(existsSync(join(root, "infra/production/host/up.sh")), "the workspace's own files need --include-custom");
  assert.doesNotMatch(read(root, ".gitignore"), /^\.infra\/$/m);
  assert.match(read(root, ".gitignore"), /^!\.infra\/custom\/$/m);

  const j = await pso(root, "infra:consolidate", "--apply", "--include-custom", "--rewrite-references", "--json");
  assert.equal(j.code, 0, j.err);
  const r = JSON.parse(j.out) as { applied: boolean; moved: Array<{ from: string; to: string }>; rewritten: Array<{ file: string }>; pending: unknown[] };
  assert.deepEqual(r.moved, [{ from: "infra/production", to: ".infra/custom/production" }]);
  assert.deepEqual(r.rewritten.map((w) => w.file).sort(), [".infra/custom/production/host/up.sh", "docs/OPERATIONS.md"]);
  assert.deepEqual(r.pending, []);
  assert.ok(!existsSync(join(root, "infra")), "one infrastructure folder");
  assert.equal(read(root, "docs/OPERATIONS.md"), "Run `.infra/custom/production/host/up.sh` on the host.\n");
  assert.match(read(root, ".infra/custom/production/host/up.sh"), /-f \.infra\/custom\/production\/override\.yml/);
  assert.match((await pso(root, "infra:consolidate")).out, /nothing to move/);
});

test("a new workspace needs no consolidation", async () => {
  const base = tmp("pso-consolidate-");
  await pso(base, "create", "workspace", "fresh");
  const r = await pso(join(base, "fresh"), "infra:consolidate");
  assert.equal(r.code, 0);
  assert.match(r.out, /already has one infrastructure folder/);
});

test("frontend:prune keeps the newest N plus the active release and its predecessor; --retain is validated", async () => {
  const base = tmp("pso-prune-");
  await pso(base, "create", "workspace", "shop");
  const root = join(base, "shop");
  const ws = JSON.parse(read(root, "pso.workspace.json")) as Record<string, unknown>;
  ws["frontends"] = [{ name: "fei-shop", kind: "fei", path: "frontends/fei-shop", port: 4200 }];
  writeFileSync(join(root, "pso.workspace.json"), JSON.stringify(ws, null, 2));
  const site = mkdtempSync(join(tmpdir(), "pso-prune-site-"));
  const def: FeiDefinition = { name: "fei-shop", orchestrator: { service: "gateway" }, microfrontends: [] };
  for (const v of ["1.0.0", "1.1.0", "1.2.0", "1.3.0", "1.4.0"]) {
    const dir = mkdtempSync(join(tmpdir(), "pso-prune-fei-"));
    for (const n of ["react", "react-dom", "react-router-dom", "react-router"]) put(dir, `node_modules/${n}/package.json`, JSON.stringify({ name: n, version: n.startsWith("react-router") ? "7.18.5" : "18.3.1" }));
    put(dir, "dist/index.html", `<html>${v}</html>`); put(dir, `dist/assets/main-${v}.js`, `console.log("${v}")`);
    buildFeiManifest({ dir, definition: def, version: v, basePath: "/" });
    publishFei({ site, dist: join(dir, "dist") });
  }
  assert.equal((await pso(root, "frontend:prune", "fei-shop", "--site", site, "--retain", "1")).code, 1, "fewer than two is refused");
  assert.equal((await pso(root, "frontend:prune", "fei-shop", "--site", site, "--retain", "all")).code, 1, "all prunes nothing: refused as a mistake");
  const r = await pso(root, "frontend:prune", "fei-shop", "--site", site, "--retain", "3", "--json");
  assert.equal(r.code, 0, r.err);
  assert.equal((JSON.parse(r.out) as { removed: number }).removed, 2);
  assert.deepEqual(feiVersions(site), ["1.2.0", "1.3.0", "1.4.0"]);
  assert.deepEqual(JSON.parse(readFileSync(join(site, "fei", "current.json"), "utf8")).version, "1.4.0", "the active release stays");
});

test("work state: an older workspace's root .pso/ becomes .infra/work/ the first time the CLI reads it, and kept results are bounded", async () => {
  const base = tmp("pso-work-");
  assert.equal((await pso(base, "create", "workspace", "shop")).code, 0);
  const root = join(base, "shop");
  put(root, ".pso/testing/runs/20261201000000-0123abcd.json", "{}\n"); put(root, ".pso/registry.json", "{}\n");
  const h = await pso(root, "test:history", "--json");
  assert.equal(h.code, 0, h.out + h.err);
  assert.ok(!existsSync(join(root, ".pso")), "the old folder was adopted");
  assert.equal(read(root, ".infra/work/testing/runs/20261201000000-0123abcd.json"), "{}\n");
  assert.ok(existsSync(join(root, ".infra", "work", "README.md")));

  // retention keeps the newest entries PSO named, never the protected one, never a file someone else put there
  const dir = join(root, ".infra", "work", "testing", "reports");
  const ids = Array.from({ length: 6 }, (_, i) => `2026120${i + 1}000000-0123abcd.html`);
  for (const id of ids) put(root, `.infra/work/testing/reports/${id}`);
  put(root, ".infra/work/testing/reports/mine.html");
  const removed = pruneNewest(dir, 2, /^\d{14}-[0-9a-f]{8}\./, ids[0]);
  assert.deepEqual(removed.sort(), ids.slice(1, 4).sort());
  for (const keep of [ids[0]!, ids[4]!, ids[5]!, "mine.html"]) assert.ok(existsSync(join(dir, keep)), keep);
  assert.equal(REPORT_RETAIN, 30); assert.equal(PROJECT_RESULTS_RETAIN, 10);
});
