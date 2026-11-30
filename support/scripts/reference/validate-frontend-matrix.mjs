#!/usr/bin/env node
// Cross-framework composition in real Chrome: 3 shells (React, Angular, Vue) x 3 microfrontend frameworks = 9 combinations.
//
// Everything is a PRODUCTION build made by the public CLI (`pso frontend:build --allow-dev-token`). Each shell is served on its own origin by a
// small server that behaves like the PSO nginx site: the production Content-Security-Policy, SPA fallback, immutable MEI releases under
// /_mei/<name>/v/<version>/ behind an atomic release pointer, and a mock orchestrator under /api that requires a bearer token.
//
// Per combination: load, render data from the orchestrator through the shared context, in-MEI routing (list -> detail), route params, browser
// back/forward, MEI-initiated navigation, context update without remount (theme), deep links after a reload (sign-in returns to the page),
// unknown sub-paths (the MEI's not-found), unmount and cleanup (no framework application left behind), no iframes, no token in the page,
// same-origin requests only, shell styles untouched, no page errors. Per shell: failure isolation and retry, permissions (navigation hidden
// and access denied), memory and DOM stability over repeated mount/unmount cycles, an independent MEI release and its rollback.
//
// Usage: node support/scripts/reference/validate-frontend-matrix.mjs <workspace> [evidence-dir] [--skip-build]
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { combos, FRAMEWORKS } from "./create-frontend-matrix.mjs";

const repo = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const cli = join(repo, "packages", "cli", "bin", "pso.js");
const ws = resolve(process.argv[2] ?? "");
const out = resolve(process.argv[3] && !process.argv[3].startsWith("--") ? process.argv[3] : join(repo, "support", "docs", "implementation", "evidence", "v030", "frontend-matrix"));
const skipBuild = process.argv.includes("--skip-build");
if (!existsSync(join(ws, "pso.workspace.json"))) { console.error("usage: validate-frontend-matrix.mjs <workspace> [evidence-dir]"); process.exit(2); }
mkdirSync(join(out, "shots"), { recursive: true });
const { chromium } = await import(new URL("../../../node_modules/playwright-core/index.mjs", import.meta.url).href);

const results = [];
const check = (group, name, cond, detail = "") => { results.push({ group, name, ok: !!cond, ...(detail ? { detail: String(detail).slice(0, 400) } : {}) }); console.log(`${cond ? "PASS" : "FAIL"}  [${group}] ${name}${detail && !cond ? `  (${String(detail).slice(0, 300)})` : ""}`); };
const pso = (...args) => { const r = spawnSync(process.execPath, [cli, ...args], { cwd: ws, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }); if (r.status !== 0) throw new Error(`pso ${args.join(" ")}:\n${r.stdout.slice(-3000)}\n${r.stderr.slice(-3000)}`); return r.stdout; };
const fe = (n) => join(ws, "frontends", n.startsWith("fei-") ? n : join("modules", n));
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

// ---------------------------------------------------------------------------------------------------------------------------------
// 1. production builds and immutable releases

const releases = join(ws, ".matrix-releases");
function stageRelease(mei) {
  const m = JSON.parse(readFileSync(join(fe(mei), "dist", "pso-manifest.json"), "utf8"));
  const dir = join(releases, mei, "v", m.version);
  rmSync(dir, { recursive: true, force: true });
  cpSync(join(fe(mei), "dist"), dir, { recursive: true });
  return m.version;
}
const active = new Map(); // mei -> version (the release pointer)
const pointer = (mei) => { const v = active.get(mei); const text = readFileSync(join(releases, mei, "v", v, "pso-manifest.json")); return { kind: "pso-mei-pointer", name: mei, manifest: `v/${v}/pso-manifest.json`, manifestSha256: sha256(text) }; };

if (!skipBuild) {
  rmSync(releases, { recursive: true, force: true });
  const t0 = Date.now();
  pso("frontend:build", "--allow-dev-token", "--version", "1.0.0");
  console.log(`built ${3 + combos.length} projects in ${Math.round((Date.now() - t0) / 1000)} s`);
}
for (const c of combos) active.set(c.name, stageRelease(c.name));

// ---------------------------------------------------------------------------------------------------------------------------------
// 2. one same-origin site per shell

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
const TYPES = { ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".html": "text/html; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };
const api = []; // every orchestrator call: { site, path, auth }
const failing = new Set(); // MEIs whose release pointer answers 503
function site(fei, port) {
  const dist = join(fe(fei), "dist");
  const meis = combos.filter((c) => c.fei === fei);
  const config = { schema: 1, fei, mode: "production", orchestrator: { basePath: "/api" }, remotes: Object.fromEntries(meis.map((c) => [c.name, { manifest: `/_mei/${c.name}/current.json` }])), auth: { kind: "dev-token" } };
  const send = (res, status, body, type, extra = {}) => { res.writeHead(status, { "content-type": type, "content-security-policy": CSP, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store", ...extra }); res.end(body); };
  const problem = (res, status, title) => send(res, status, JSON.stringify({ type: "about:blank", title, status }), "application/problem+json");
  const server = createServer((req, res) => {
    const u = new URL(req.url, `http://localhost:${port}`);
    const p = decodeURIComponent(u.pathname);
    if (p === "/pso-runtime-config.json") return send(res, 200, JSON.stringify(config), "application/json");
    if (p.startsWith("/api/")) {
      const auth = /^Bearer \S+$/.test(req.headers.authorization ?? "");
      api.push({ site: fei, path: p, auth });
      if (!auth) return problem(res, 401, "Unauthorized");
      const [, , domain, id] = p.split("/");
      const rec = (n) => ({ id: String(n), name: `${domain} record ${n === 1 ? "one" : n === 2 ? "two" : n}` });
      if (!id) return send(res, 200, JSON.stringify([rec(1), rec(2)]), "application/json");
      return /^[12]$/.test(id) ? send(res, 200, JSON.stringify(rec(Number(id))), "application/json") : problem(res, 404, "Not Found");
    }
    const mm = /^\/_mei\/(mei-[a-z0-9-]+)\/(.+)$/.exec(p);
    if (mm) {
      const [, mei, rest] = mm;
      if (!active.has(mei)) return problem(res, 404, "Not Found");
      if (rest === "current.json") return failing.has(mei) ? problem(res, 503, "Service Unavailable") : send(res, 200, JSON.stringify(pointer(mei)), "application/json");
      const f = join(releases, mei, ...rest.split("/"));
      if (!f.startsWith(join(releases, mei)) || !existsSync(f)) return problem(res, 404, "Not Found");
      return send(res, 200, readFileSync(f), TYPES[extname(f)] ?? "application/octet-stream", { "access-control-allow-origin": "*", "cache-control": "public, max-age=31536000, immutable" });
    }
    const f = join(dist, ...p.split("/").filter(Boolean));
    if (p !== "/" && f.startsWith(dist) && existsSync(f) && !readdirSync(dist).includes("") && extname(f)) return send(res, 200, readFileSync(f), TYPES[extname(f)] ?? "application/octet-stream");
    // SPA fallback: the entry page, with the per-response style nonce exactly like the PSO nginx site ($request_id + sub_filter)
    const nonce = randomBytes(16).toString("hex");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": CSP.replace("style-src 'self'", `style-src 'self' 'nonce-${nonce}'`), "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-cache" });
    return res.end(readFileSync(join(dist, "index.html"), "utf8").split("__PSO_CSP_NONCE__").join(nonce));
  });
  return new Promise((ok) => server.listen(port, "127.0.0.1", () => ok(server)));
}
const ports = Object.fromEntries(FRAMEWORKS.map((h, i) => [`fei-h${h}`, 47310 + i]));
const servers = await Promise.all(Object.entries(ports).map(([f, p]) => site(f, p)));

// ---------------------------------------------------------------------------------------------------------------------------------
// 3. browser

const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const token = (scopes) => `${b64u({ alg: "none", typ: "JWT" })}.${b64u({ sub: "ana", name: "Ana Lima", exp: Math.floor(Date.now() / 1000) + 3600, scope: scopes.join(" ") })}.dev`;
const allScopes = combos.map((c) => `${c.domain}:read`);
const browser = await chromium.launch({ channel: "chrome", args: ["--js-flags=--expose-gc"] });
const shot = (page, n) => page.screenshot({ path: join(out, "shots", `${n}.png`), fullPage: true });

async function session(fei, scopes = allScopes, startPath = "/") {
  const origin = `http://localhost:${ports[fei]}`;
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await ctx.newPage();
  const s = { fei, origin, ctx, page, errors: [], foreign: [], tok: token(scopes) };
  await page.addInitScript(() => { window.__psoCsp = []; document.addEventListener("securitypolicyviolation", (e) => window.__psoCsp.push(`${e.violatedDirective} ${e.blockedURI}`)); });
  page.on("pageerror", (e) => s.errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error" && !/status of (401|403|404|503)/.test(m.text())) s.errors.push(`console: ${m.text()}`); });
  if (process.env.MATRIX_TRACE) page.on("framenavigated", (f) => { if (f === page.mainFrame()) console.log(`  nav -> ${f.url()}`); });
  page.on("request", (r) => { if (!r.url().startsWith(origin) && !r.url().startsWith("data:")) s.foreign.push(r.url()); });
  await page.goto(`${origin}${startPath}`);
  await signIn(s);
  return s;
}
async function signIn(s) {
  await s.page.waitForSelector("#dev-token", { timeout: 30_000 });
  await s.page.fill("#dev-token", s.tok);
  await s.page.click("button[type=submit]");
  await s.page.waitForFunction(() => !location.pathname.startsWith("/login"), null, { timeout: 15_000 });
}
const markers = (page) => page.evaluate(() => ({ ng: document.querySelectorAll("pso-mei-root[ng-version], pso-mei-root [ng-version]").length, vue: document.querySelectorAll("[data-pso-mei-host] [data-v-app], [data-pso-mei-host][data-v-app]").length, meis: [...document.querySelectorAll("[data-pso-mei]")].map((e) => e.getAttribute("data-pso-mei")) }));
const frameworkOfMei = (page, name) => page.evaluate((n) => {
  const root = document.querySelector(`[data-pso-mei="${n}"]`);
  if (!root) return "missing";
  const box = root.closest("[data-pso-mei-host]"); // the element a shell mounts a lifecycle MEI into (absent: a React MEI in a React shell's own tree)
  if (!box) return "react";
  if (box.querySelector("pso-mei-root[ng-version]")) return "angular";
  if (box.hasAttribute("data-v-app")) return "vue";
  return "react";
}, name);
const hostFramework = (page) => page.evaluate(() => (document.querySelector("pso-fei-root[ng-version]") ? "angular" : document.querySelector("#root[data-v-app]") ? "vue" : document.querySelector("#root") ? "react" : "unknown"));
const headerBg = (page) => page.evaluate(() => { const h = document.querySelector("header"); return h ? getComputedStyle(h).backgroundColor + "|" + getComputedStyle(document.body).margin : "none"; });

try {
  const only = (process.env.MATRIX_HOSTS ?? "").split(",").filter(Boolean);
  for (const host of FRAMEWORKS.filter((h) => !only.length || only.includes(h))) {
    const fei = `fei-h${host}`;
    const s = await session(fei);
    const { page } = s;
    check(`${host} shell`, "signed in and the shell renders", await page.locator("header").first().waitFor({ timeout: 20_000 }).then(() => true, () => false), page.url());
    check(`${host} shell`, `the shell runs on ${host}`, (await hostFramework(page)) === host, await hostFramework(page));
    const styleBefore = await headerBg(page);
    await shot(page, `${host}-00-home`);

    for (const c of combos.filter((x) => x.host === host)) {
      const g = `${host} host + ${c.mei} MEI`;
      const D = c.domain;
      const apiBefore = api.length;
      // host-initiated navigation through the shell's menu
      await page.click(`#sidebar a[href$="/${D}"]`);
      const listed = await page.locator(`text=${D} record one`).first().waitFor({ timeout: 30_000 }).then(() => true, () => false);
      check(g, "loads and renders orchestrator data through the shared context", listed, page.url());
      check(g, `the microfrontend runs on ${c.mei}`, (await frameworkOfMei(page, c.name)) === c.mei, await frameworkOfMei(page, c.name));
      check(g, "orchestrator calls carry the shell's credentials (the MEI never sees the token)", api.slice(apiBefore).some((a) => a.path === `/api/${D}` && a.auth));
      await page.evaluate((n) => { window.__psoMark = document.querySelector(`[data-pso-mei="${n}"]`); }, c.name);
      const h1Variant = await page.evaluate((n) => { const h = document.querySelector(`[data-pso-mei="${n}"] h1`); return h ? getComputedStyle(h).fontVariantNumeric : "none"; }, c.name);
      if (c.mei === "angular") {
        check(g, "Angular component styles (inline) apply under the production CSP", h1Variant === "tabular-nums", h1Variant);
        check(g, "Angular's component <style> elements carry the response's nonce", await page.evaluate(() => [...document.querySelectorAll("style")].some((x) => x.nonce && x.textContent.includes("tabular-nums"))));
      } else check(g, "Angular component styles do not leak into this microfrontend", h1Variant !== "tabular-nums", h1Variant);
      await shot(page, `${host}-${c.mei}-01-list`);
      // in-MEI routing with a parameter
      await page.click(`[data-pso-mei="${c.name}"] a:has-text("${D} record one")`);
      const detail = await page.locator(`text=id 1`).first().waitFor({ timeout: 15_000 }).then(() => true, () => false);
      check(g, "in-MEI navigation to /:id renders the detail (route parameter)", detail && new URL(page.url()).pathname === `/${D}/1`, page.url());
      const same = () => page.evaluate((n) => window.__psoMark === document.querySelector(`[data-pso-mei="${n}"]`) && window.__psoMark.isConnected, c.name);
      check(g, "in-MEI navigation keeps the MEI mounted (state preserved)", await same());
      if (c.mei === "angular") { const caps = await page.evaluate((n) => { const p = document.querySelector(`[data-pso-mei="${n}"] .pso-record-id`); return p ? getComputedStyle(p).fontVariantCaps : "none"; }, c.name); check(g, "Angular external component stylesheet (styleUrl) applies", caps === "all-small-caps", caps); }
      await shot(page, `${host}-${c.mei}-02-detail`);
      // context update without remount
      const t0 = await page.getAttribute(`[data-pso-mei="${c.name}"]`, "data-pso-theme");
      await page.click('header button[aria-label^="Switch to"]');
      await page.waitForFunction(([n, t]) => document.querySelector(`[data-pso-mei="${n}"]`)?.getAttribute("data-pso-theme") !== t, [c.name, t0], { timeout: 5000 }).catch(() => undefined);
      const t1 = await page.getAttribute(`[data-pso-mei="${c.name}"]`, "data-pso-theme");
      check(g, "a context change (theme) reaches the MEI without remounting it", t0 && t1 && t0 !== t1 && await same(), `${t0} -> ${t1}`);
      await page.click('header button[aria-label^="Switch to"]');
      // browser history owned by the host
      await page.goBack();
      const back = await page.locator(`text=${D} record two`).first().waitFor({ timeout: 10_000 }).then(() => true, () => false);
      check(g, "browser back returns to the list (host history drives the MEI router)", back && new URL(page.url()).pathname === `/${D}`, page.url());
      await page.goForward();
      const fwd = await page.locator("text=id 1").first().waitFor({ timeout: 10_000 }).then(() => true, () => false);
      check(g, "browser forward returns to the detail", fwd && new URL(page.url()).pathname === `/${D}/1`, page.url());
      // MEI-initiated navigation back to its own list
      await page.click(`[data-pso-mei="${c.name}"] a:has-text("All ")`);
      const up = await page.waitForFunction((d) => location.pathname === `/${d}`, D, { timeout: 10_000 }).then(() => true, () => false);
      check(g, "MEI-initiated navigation changes the host URL", up && await same(), page.url());
      // unknown sub-path: the MEI's own not-found, inside the shell
      await page.evaluate((d) => { history.pushState(null, "", `/${d}/x/y`); dispatchEvent(new PopStateEvent("popstate")); }, D);
      const nf = await page.locator('[data-pso="mei-not-found"]').first().waitFor({ timeout: 10_000 }).then(() => true, () => false);
      check(g, "an unknown sub-path renders the MEI's not-found page inside the shell", nf, page.url());
      // leave: unmount and cleanup
      await page.click('#sidebar a[href="/"], #sidebar a[href$="/"]:has-text("Home")');
      await page.waitForFunction((n) => !document.querySelector(`[data-pso-mei="${n}"]`), c.name, { timeout: 10_000 }).catch(() => undefined);
      const mk = await markers(page);
      check(g, "leaving unmounts the MEI and its framework application", !mk.meis.includes(c.name) && mk.ng === 0 && mk.vue === 0, JSON.stringify(mk));
    }
    // deep link after a reload: the in-memory session is gone, sign-in returns to the requested page
    const dl = combos.find((x) => x.host === host && x.mei !== host) ?? combos.find((x) => x.host === host);
    await page.goto(`${s.origin}/${dl.domain}/2`);
    await signIn(s);
    const deep = await page.locator("text=id 2").first().waitFor({ timeout: 30_000 }).then(() => true, () => false);
    check(`${host} shell`, `deep link /${dl.domain}/2 (${dl.mei} MEI) opens after sign-in`, deep && new URL(page.url()).pathname === `/${dl.domain}/2`, page.url());
    await shot(page, `${host}-03-deep-link`);
    check(`${host} shell`, "shell styles are unchanged by the microfrontends", (await headerBg(page)) === styleBefore, `${styleBefore} / ${await headerBg(page)}`);
    check(`${host} shell`, "no iframe is used", (await page.locator("iframe").count()) === 0);
    check(`${host} shell`, "the access token is not in the page, storage or globals", await page.evaluate((t) => !document.documentElement.outerHTML.includes(t) && !JSON.stringify({ ...sessionStorage }).includes(t) && !JSON.stringify({ ...localStorage }).includes(t) && !Object.keys(window).some((k) => { try { return typeof window[k] === "string" && window[k].includes(t); } catch { return false; } }), s.tok));
    check(`${host} shell`, "every request stays on the shell's origin", s.foreign.length === 0, s.foreign.join(", "));

    // memory and DOM stability across repeated mount/unmount of the three microfrontends
    const cyc = combos.filter((x) => x.host === host);
    const cdp = await s.ctx.newCDPSession(page);
    await cdp.send("Performance.enable");
    const measure = async () => { await cdp.send("HeapProfiler.collectGarbage"); await page.waitForTimeout(200); await cdp.send("HeapProfiler.collectGarbage"); const m = (await cdp.send("Performance.getMetrics")).metrics; const v = (n) => m.find((x) => x.name === n)?.value ?? 0; return { heap: v("JSHeapUsedSize"), nodes: v("Nodes"), listeners: v("JSEventListeners") }; };
    const loop = async (n) => { for (let i = 0; i < n; i++) for (const c of cyc) { await page.click(`#sidebar a[href$="/${c.domain}"]`); await page.locator(`text=${c.domain} record one`).first().waitFor({ timeout: 20_000 }); } await page.click('#sidebar a:has-text("Home")'); await page.waitForTimeout(300); };
    await loop(2);
    const m0 = await measure();
    await loop(10);
    const m1 = await measure();
    const growth = (m1.heap - m0.heap) / m0.heap;
    check(`${host} shell`, "30 more mount/unmount cycles: heap growth under 15% after GC", growth < 0.15, `heap ${(m0.heap / 1e6).toFixed(1)} -> ${(m1.heap / 1e6).toFixed(1)} MB (${(growth * 100).toFixed(1)}%)`);
    check(`${host} shell`, "30 more mount/unmount cycles: DOM nodes and listeners return to their level", m1.listeners <= m0.listeners + 20 && m1.nodes <= m0.nodes * 1.15 + 200, `nodes ${m0.nodes} -> ${m1.nodes}, listeners ${m0.listeners} -> ${m1.listeners}`);
    writeFileSync(join(out, `memory-${host}.json`), JSON.stringify({ host, before: m0, after: m1, cycles: 30 }, null, 2));

    // failure isolation: one MEI's release is unreachable (a new page load: nothing of it is loaded yet)
    const victim = cyc.find((x) => x.mei !== host) ?? cyc[0];
    failing.add(victim.name);
    await page.goto(s.origin + "/"); await signIn(s);
    await page.click(`#sidebar a[href$="/${victim.domain}"]`);
    const down = await page.locator("text=is unavailable").first().waitFor({ timeout: 30_000 }).then(() => true, () => false);
    check(`${host} shell`, `an unreachable MEI (${victim.mei}) shows the shell's error page`, down);
    await shot(page, `${host}-04-mei-unavailable`);
    const other = cyc.find((x) => x !== victim);
    await page.click(`#sidebar a[href$="/${other.domain}"]`);
    check(`${host} shell`, "the rest of the application keeps working (another MEI loads)", await page.locator(`text=${other.domain} record one`).first().waitFor({ timeout: 20_000 }).then(() => true, () => false));
    failing.delete(victim.name);
    await page.click(`#sidebar a[href$="/${victim.domain}"]`);
    const retryBtn = page.locator("button:has-text('Try again')");
    if (await retryBtn.count()) await retryBtn.first().click();
    check(`${host} shell`, "after recovery, retry loads the MEI", await page.locator(`text=${victim.domain} record one`).first().waitFor({ timeout: 30_000 }).then(() => true, () => false));

    // independent release and rollback of one MEI: the shell is not rebuilt
    const rel = victim;
    const srcDir = join(fe(rel.name), "src", "pages");
    const pageFile = readdirSync(srcDir).map((f) => join(srcDir, f)).find((f) => /home/i.test(f));
    const original = readFileSync(pageFile, "utf8");
    const Title = rel.domain.charAt(0).toUpperCase() + rel.domain.slice(1);
    writeFileSync(pageFile, original.replace(`>${Title}</h1>`, `>${Title} (release 1.1.0)</h1>`));
    try { pso("frontend:build", rel.name, "--allow-dev-token", "--version", "1.1.0"); } finally { writeFileSync(pageFile, original); }
    stageRelease(rel.name);
    active.set(rel.name, "1.1.0");
    await page.goto(`${s.origin}/${rel.domain}`); await signIn(s);
    check(`${host} shell`, `independent release: ${rel.name} 1.1.0 is live without rebuilding the shell`, await page.locator("text=(release 1.1.0)").first().waitFor({ timeout: 30_000 }).then(() => true, () => false));
    await shot(page, `${host}-05-release-1.1.0`);
    active.set(rel.name, "1.0.0");
    await page.goto(`${s.origin}/${rel.domain}`); await signIn(s);
    const rolled = await page.locator(`text=${rel.domain} record one`).first().waitFor({ timeout: 30_000 }).then(() => true, () => false);
    check(`${host} shell`, `rollback: ${rel.name} is back on 1.0.0`, rolled && (await page.locator("text=(release 1.1.0)").count()) === 0);
    check(`${host} shell`, "no page errors during the whole session", s.errors.length === 0, s.errors.slice(0, 5).join(" | "));
    const violations = await page.evaluate(() => window.__psoCsp ?? []);
    check(`${host} shell`, "no Content-Security-Policy violation (no inline style or script was refused)", violations.length === 0, violations.slice(0, 5).join(" | "));
    if (host === "angular") check(`${host} shell`, "the Angular shell's own component stylesheet applies", (await page.evaluate(() => getComputedStyle(document.querySelector("main")).scrollMarginTop)) === "56px");
    await s.ctx.close();

    // permissions: a session without the scope of one MEI
    const lacking = cyc.find((x) => x.mei !== host) ?? cyc[0];
    const p2 = await session(fei, allScopes.filter((x) => x !== `${lacking.domain}:read`));
    check(`${host} shell`, `navigation hides ${lacking.name} from a session without ${lacking.domain}:read`, (await p2.page.locator(`#sidebar a[href$="/${lacking.domain}"]`).count()) === 0);
    await p2.page.evaluate((d) => { history.pushState(null, "", `/${d}`); dispatchEvent(new PopStateEvent("popstate")); }, lacking.domain);
    check(`${host} shell`, "opening it anyway shows the shell's access-denied page (and the MEI is never loaded)", await p2.page.locator("text=Access denied").first().waitFor({ timeout: 15_000 }).then(() => true, () => false) && (await p2.page.locator(`[data-pso-mei="${lacking.name}"]`).count()) === 0);
    await shot(p2.page, `${host}-06-access-denied`);
    await p2.ctx.close();
  }
} finally {
  await browser.close();
  for (const s of servers) s.close();
}

const failed = results.filter((r) => !r.ok);
const summary = { date: new Date().toISOString(), combinations: combos.length, checks: results.length, passed: results.length - failed.length, failed: failed.length, results };
writeFileSync(join(out, "results.json"), JSON.stringify(summary, null, 2));
console.log(`\n${summary.passed}/${summary.checks} checks passed (${combos.length} combinations)${failed.length ? `; FAILED: ${failed.map((f) => `[${f.group}] ${f.name}`).join("; ")}` : ""}`);
process.exit(failed.length ? 1 : 0);
