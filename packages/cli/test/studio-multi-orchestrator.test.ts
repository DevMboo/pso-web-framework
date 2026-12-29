import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { startStudio } from "../src/studio.ts";
import { pso, tmp } from "./helpers.ts";

/** Studio in a real browser with several orchestrators: every page names them, and the filters separate them. */
test("Studio shows several orchestrators", { timeout: 180_000 }, async (t) => {
  let browser: Browser | undefined;
  for (const channel of ["chrome", "msedge"]) { try { browser = await chromium.launch({ channel }); break; } catch { /* next */ } }
  if (!browser) { t.skip("no Chrome or Edge installation found for Playwright"); return; }
  const base = tmp("pso-studio-multi-"), root = join(base, "shop"), shots = process.env["PSO_SCREENSHOTS"];
  if (shots) mkdirSync(shots, { recursive: true });
  const ok = async (cwd: string, ...a: string[]) => { const r = await pso(cwd, ...a); assert.equal(r.code, 0, `${a.join(" ")}\n${r.out}${r.err}`); };
  await ok(base, "create", "workspace", "shop");
  await ok(root, "create", "orchestrator", "gateway", "--runtime", "pso"); await ok(root, "create", "orchestrator", "backoffice", "--runtime", "pso");
  await ok(root, "create", "service", "catalog");
  await ok(root, "make:resource", "stock", "--service", "catalog", "--orchestrator", "backoffice", "--public");
  await ok(root, "create", "fei", "shop", "--orchestrator", "gateway"); await ok(root, "create", "fei", "admin", "--orchestrator", "backoffice");
  const studio = await startStudio({ root });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
    const errors: string[] = [];
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); }); page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(studio.url);
    const go = async (id: string) => {
      await page.evaluate((h) => { location.hash = h; }, `#/${id}`);
      await page.waitForFunction((i) => document.querySelector(`.nav-item[data-id=${i}]`)?.getAttribute("aria-current") === "page" && !!document.querySelector("#main h1"), id);
      await page.waitForLoadState("networkidle");
      assert.equal(await page.locator("#main .state.error").count(), 0, `${id} has no error state`);
      if (shots) await page.screenshot({ path: join(shots, `multi-${id}.png`), fullPage: true });
      return (await page.textContent("#main")) ?? "";
    };
    assert.match(await go("workspaces"), /gateway, backoffice/);
    for (const id of ["overview", "services", "settings", "diagnostics"]) await go(id);
    const topology = await go("overview"); assert.match(topology, /gateway/); assert.match(topology, /backoffice/); assert.match(topology, /loaded from 2 orchestrators/);

    // routes: both by default, each row says whose it is, the filter keeps one
    await go("routes");
    const rows = () => page.locator("#main tbody tr").allTextContents();
    const both = await rows();
    assert.ok(both.some((r) => /gateway/.test(r)) && both.some((r) => /backoffice/.test(r)), both.join("\n"));
    await page.getByLabel("Orchestrator").selectOption("backoffice"); await page.waitForTimeout(200);
    const mine = await rows();
    assert.ok(mine.length > 0 && mine.length < both.length && mine.every((r) => /backoffice/.test(r)), mine.join("\n"));
    assert.ok(mine.some((r) => /\/stock/.test(r)));
    await page.getByLabel("Orchestrator").selectOption("gateway"); await page.waitForTimeout(200);
    assert.ok((await rows()).every((r) => !/\/stock/.test(r)), "a route of the other orchestrator is not listed");

    // modules: one orchestrator at a time
    assert.doesNotMatch(await go("modules"), /stock/i);
    await page.getByLabel("Orchestrator").selectOption("backoffice"); await page.waitForTimeout(400);
    assert.match((await page.textContent("#main")) ?? "", /stock/i);
    if (shots) await page.screenshot({ path: join(shots, "multi-modules-backoffice.png"), fullPage: true });

    const security = await go("security");
    assert.match(security, /Authentication: gateway/); assert.match(security, /Authentication: backoffice/); assert.match(security, /backoffice: GET \/stock/);
    assert.match(await go("frontend"), /gateway [0-9a-f]{12}backoffice [0-9a-f]{12}/, "the contract version of each orchestrator");
    // API client: an endpoint names its orchestrator, and choosing it selects that orchestrator as the target
    await go("api-client");
    for (const o of ["backoffice", "gateway"]) {
      await page.locator(".endpoint", { hasText: "/products/options" }).filter({ hasText: `${o}, ` }).click();
      assert.match(await page.getByLabel("Target").inputValue(), o === "gateway" ? /^(edge:api|process:gateway)$/ : /^(edge:api|process):backoffice$/, o);
    }
    assert.deepEqual(errors, []);
  } finally { await studio.close(); await browser.close(); rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); }
});
