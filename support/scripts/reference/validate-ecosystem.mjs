#!/usr/bin/env node
// The 0.3.0 ecosystem against the REAL infrastructure, in real Chrome: no simulated API. The workspace of create-ecosystem-workspace.mjs runs in Docker
// (PSO Edge with strict TLS, the Node orchestrator, Keycloak, PostgreSQL, Redis, Spring Boot, ASP.NET Core, FastAPI, Django and Laravel services,
// mutual TLS between them) with an ISOLATED local OpenTelemetry collector (Jaeger all-in-one, private network only, no data leaves the machine).
//
// Angular shell (fei-ng) and Vue shell (fei-vu), each with an Angular, a Vue and a React microfrontend:
//   OIDC Authorization Code + PKCE at Keycloak, session restoration after a reload, token refresh, sign-out; protected routes; permissions
//   enforced by the services (bob may read, not write); real CRUD through the orchestrator to the .NET service and PostgreSQL; RFC 9457
//   problems shown by the microfrontend; PSO Channels authenticated and delivering the event the .NET service published; cross-framework
//   composition with the authenticated context; independent publication of a microfrontend release and its rollback; unauthenticated and
//   forged requests refused. Then the distributed trace: browser request -> edge -> orchestrator -> billing (.NET) -> outbox -> Redis ->
//   the consumers in catalog (Spring), intelligence (FastAPI), reports (Django) and inventory (Laravel); then catalog (Spring) as a producer:
//   its outbox relay -> intelligence and its direct publication -> inventory; and the log lines carrying the trace id.
//
// Usage: node support/scripts/reference/validate-ecosystem.mjs <workspace> [evidence-dir] [--skip-up] [--keep]
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const cli = join(repo, "packages", "cli", "bin", "pso.js");
const ws = resolve(process.argv[2] ?? "");
const out = resolve(process.argv[3] && !process.argv[3].startsWith("--") ? process.argv[3] : join(repo, "support", "docs", "implementation", "evidence", "v030", "ecosystem-real"));
const flag = (n) => process.argv.includes(`--${n}`);
mkdirSync(join(out, "shots"), { recursive: true });
const { chromium } = await import(new URL("../../../node_modules/playwright-core/index.mjs", import.meta.url).href);

const results = [];
const limitations = [];
const t0 = Date.now();
const check = (group, name, ok, detail = "") => { results.push({ group, name, ok: !!ok, ...(detail ? { detail: String(detail).slice(0, 500) } : {}) }); console.log(`[${String(Math.round((Date.now() - t0) / 1000)).padStart(5)} s] ${ok ? "PASS" : "FAIL"}  [${group}] ${name}${ok || !detail ? "" : `  (${String(detail).slice(0, 400)})`}`); return !!ok; };
const pso = (...args) => { const r = spawnSync(process.execPath, [cli, ...args], { cwd: ws, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, PSO_NO_BROWSER: "1" } }); return { code: r.status, out: `${r.stdout}${r.stderr}` }; };
const must = (label, r) => { if (!check("setup", label, r.code === 0, r.out.slice(-1500))) { process.exitCode = 1; throw new Error(`${label} failed`); } return r; };
const docker = (...a) => spawnSync("docker", a, { encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// published versions are immutable: every run publishes its own (the patch number is the run), the rollback returns to it
const RUN = Math.floor(Date.now() / 1000) % 1_000_000;
const V1 = `1.0.${RUN}`, V2 = `1.1.${RUN}`;

// ---------------------------------------------------------------------------------------------------------------------------------
// 1. the stack

if (!flag("skip-up")) {
  must("infra:apply", pso("infra:apply", "--yes"));
  // the shells are published first: their nginx containers are healthy only once they serve a release
  must("frontend:build --env local", pso("frontend:build", "--env", "local", "--version", V1));
  must("frontend:publish --all --env local", pso("frontend:publish", "--all", "--env", "local"));
  must("docker:up --build --vendor (5 runtimes, Keycloak, PostgreSQL, Redis, edge)", pso("docker:up", "--env", "local", "--build", "--vendor", "--timeout", "1800"));
}
const net = docker("network", "ls", "--format", "{{.Name}}").stdout.split("\n").find((n) => /internal$/.test(n) && n.includes("eco"));
check("setup", `the topology's private network exists (${net})`, !!net);
docker("rm", "-f", "pso-otel");
// the isolated collector: on the private network only (OTLP 4318 reachable by the services), its query port published on loopback for this script
must("isolated OpenTelemetry collector (Jaeger all-in-one, OTLP)", { code: docker("run", "-d", "--name", "pso-otel", "--network", net, "-p", "127.0.0.1:16686:16686", "-e", "COLLECTOR_OTLP_ENABLED=true", "jaegertracing/all-in-one:1.62.0").status, out: "" });
// services that started before the collector existed reconnect on their own (exports are retried per batch); restart them so they export from the start
must("restart the services after the collector started", pso("docker:restart", "billing", "catalog", "intelligence", "reports", "inventory", "gateway", "--env", "local"));
await sleep(20_000);

// strict TLS: Chrome trusts the edge certificate of this environment only (its public key is pinned); nothing is bypassed
const leaf = new X509Certificate(readFileSync(join(ws, ".infra", "certs", "local", "edge", "tls.crt")));
const spki = createHash("sha256").update(leaf.publicKey.export({ type: "spki", format: "der" })).digest("base64");
const pw = (u) => readFileSync(join(ws, ".infra", "secrets", "local", `user-${u}`), "utf8").trim();
const ORIGIN = { ng: "https://ng.pso.localhost:8443", vu: "https://vu.pso.localhost:8443" };
const AUTH = "https://auth.pso.localhost:8443";
const browser = await chromium.launch({ channel: "chrome", args: ["--host-resolver-rules=MAP *.pso.localhost 127.0.0.1", `--ignore-certificate-errors-spki-list=${spki}`] });
const shot = (page, n) => page.screenshot({ path: join(out, "shots", `${n}.png`), fullPage: true });

async function session(label) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const s = { label, ctx, page, errors: [], requests: [], csp: [], navigations: [] };
  await page.addInitScript(() => { window.__psoCsp = []; document.addEventListener("securitypolicyviolation", (e) => window.__psoCsp.push(`${e.violatedDirective} ${e.blockedURI}`)); });
  page.on("pageerror", (e) => s.errors.push(e.message));
  page.on("request", (r) => s.requests.push({ url: r.url(), method: r.method(), post: r.method() === "POST" ? (r.postData() ?? "") : "", auth: r.headers().authorization ?? "" }));
  page.on("framenavigated", (f) => { if (f === page.mainFrame()) s.navigations.push(f.url()); });
  s.refreshedAt = 0; // when the browser RECEIVED a refresh_token grant answer
  page.on("response", (r) => { if (r.url().includes("/protocol/openid-connect/token") && /grant_type=refresh_token/.test(r.request().postData() ?? "") && r.status() === 200) s.refreshedAt = s.requests.length; });
  return s;
}
const kcLogin = async (page, user) => { await page.waitForSelector("#username", { timeout: 60_000 }); await page.fill("#username", user); await page.fill("#password", pw(user)); await page.click("#kc-login"); };
async function signIn(s, origin, user, path = "/") {
  await s.page.goto(`${origin}${path}`, { waitUntil: "domcontentloaded" });
  const cont = s.page.locator("button:has-text('Continue')");
  await cont.first().waitFor({ timeout: 60_000 });
  await cont.first().click();
  await kcLogin(s.page, user);
  await s.page.waitForURL((u) => u.origin === origin && !u.pathname.startsWith("/auth/callback") && !u.pathname.startsWith("/login"), { timeout: 60_000 });
}
const nav = async (page, domain) => { await page.click(`#sidebar a[href$="/${domain}"]`); await page.waitForURL((u) => u.pathname.startsWith(`/${domain}`), { timeout: 20_000 }); };

const sku = `SKU-${randomBytes(3).toString("hex").toUpperCase()}`;
let traceProductSku = null;
try {
  for (const host of ["ng", "vu"]) {
    const origin = ORIGIN[host];
    const fw = host === "ng" ? "angular" : "vue";
    const crud = host === "ng" ? "panng" : "pvuvu";
    const others = host === "ng" ? ["pvung", "preng"] : ["panvu", "prevu"];
    const g = `${fw} shell`;
    // protected route without a session
    const visitor = await session(`${host}-visitor`);
    await visitor.page.goto(`${origin}/${crud}`, { waitUntil: "domcontentloaded" });
    await visitor.page.locator("button:has-text('Continue'), #username").first().waitFor({ timeout: 60_000 }).catch(() => undefined);
    check(g, "a protected microfrontend route asks a visitor without a session to sign in", /\/login/.test(new URL(visitor.page.url()).pathname) || new URL(visitor.page.url()).origin === AUTH, visitor.page.url());
    const unauth = await visitor.page.evaluate(async () => { const r = await fetch("/api/products"); return [r.status, r.headers.get("content-type"), (await r.json()).code]; });
    check(g, "the orchestrator refuses an unauthenticated API request (401 Problem Details)", unauth[0] === 401 && /problem\+json/.test(unauth[1] ?? ""), JSON.stringify(unauth));
    const forged = await visitor.page.evaluate(async () => { const t = `${btoa(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${btoa(JSON.stringify({ sub: "ana", scope: "products:write", exp: 9999999999 }))}.Zm9yZ2Vk`; const r = await fetch("/api/products", { headers: { authorization: `Bearer ${t}` } }); return r.status; });
    check(g, "a forged token is refused (401)", forged === 401, String(forged));
    await visitor.ctx.close();

    // ana: OIDC + PKCE
    const ana = await session(`${host}-ana`);
    await signIn(ana, origin, "ana");
    const authz = ana.requests.find((r) => r.url.startsWith(`${AUTH}/`) && r.url.includes("/protocol/openid-connect/auth"));
    const q = authz ? new URL(authz.url).searchParams : new URLSearchParams();
    check(g, "sign-in is OIDC Authorization Code with PKCE (S256) at Keycloak", q.get("response_type") === "code" && q.get("code_challenge_method") === "S256" && (q.get("code_challenge") ?? "").length >= 43, authz?.url.replace(/code_challenge=[^&]+/, "code_challenge=…"));
    check(g, "the token exchange happened in the browser (code + verifier), no token in the URL", ana.requests.some((r) => r.url.includes("/protocol/openid-connect/token") && /grant_type=authorization_code/.test(r.post) && /code_verifier=/.test(r.post)) && !/access_token=/.test(ana.page.url()));
    await ana.page.locator("header").first().waitFor({ timeout: 30_000 });
    await shot(ana.page, `${host}-01-signed-in`);

    // CRUD through the real orchestrator to the .NET service and PostgreSQL
    await nav(ana.page, crud);
    await ana.page.locator('[data-pso="products"]').waitFor({ timeout: 30_000 });
    const mySku = `${sku}-${host.toUpperCase()}`;
    await ana.page.fill('[data-pso="create-form"] input[name="sku"]', mySku);
    await ana.page.fill('[data-pso="create-form"] input[name="name"]', `Desk ${mySku}`);
    await ana.page.fill('[data-pso="create-form"] input[name="price"]', "12.50");
    const created = ana.page.waitForResponse((r) => r.url().endsWith("/api/products") && r.request().method() === "POST", { timeout: 30_000 });
    await ana.page.click('[data-pso="create-form"] button[type="submit"]');
    const cr = await created;
    check(g, `POST /api/products (${fw} MEI) is created by the .NET service (201)`, cr.status() === 201, String(cr.status()));
    traceProductSku ??= mySku;
    check(g, "the new product is listed (GET through the orchestrator)", await ana.page.locator(`[data-pso="products"] >> text=${mySku}`).first().waitFor({ timeout: 20_000 }).then(() => true, () => false));
    check(g, "PSO Channels: the authenticated socket delivers the event the .NET service published (outbox -> Redis -> orchestrator -> browser)",
      await ana.page.locator(`[data-pso="event"] >> text=billing.product-created ${mySku}`).first().waitFor({ timeout: 45_000 }).then(() => true, () => false), await ana.page.locator('[data-pso="live"]').innerText().catch(() => ""));
    await shot(ana.page, `${host}-02-crud-and-live-event`);
    // RFC 9457: the same SKU again is a conflict the microfrontend shows from the problem
    await ana.page.click('[data-pso="create-form"] button[type="submit"]');
    const problem = await ana.page.locator('[data-pso="problem"]').first().textContent({ timeout: 20_000 }).catch(() => "");
    check(g, "a duplicate SKU is answered 409 with an RFC 9457 problem shown by the microfrontend", /^409\b/.test(problem ?? "") && /\(.+\)/.test(problem ?? ""), problem);
    await shot(ana.page, `${host}-03-problem-details`);
    // detail (route param) and delete
    await ana.page.click(`[data-pso="products"] a:has-text("${mySku}")`);
    check(g, "the detail route loads the record by id", await ana.page.locator(`text=Desk ${mySku}`).first().waitFor({ timeout: 20_000 }).then(() => true, () => false), ana.page.url());
    await ana.page.goBack();
    // cross-framework microfrontends in the same shell, same authenticated context (their default list page shows the name, which carries the SKU)
    for (const d of others) {
      await nav(ana.page, d);
      const fwOf = d.startsWith("pan") ? "angular" : d.startsWith("pvu") ? "vue" : "react";
      check(g, `the ${fwOf} microfrontend lists the product with the shell's session (cross-framework, real API)`, await ana.page.locator(`text=${mySku}`).first().waitFor({ timeout: 30_000 }).then(() => true, () => false));
      await shot(ana.page, `${host}-04-${fwOf}-mei`);
    }
    check(g, "no Content-Security-Policy violation (Angular component styles use the response nonce)", (await ana.page.evaluate(() => window.__psoCsp)).length === 0, (await ana.page.evaluate(() => window.__psoCsp)).join(" | "));
    // session restoration: the token lives in memory; after a reload the provider's session is restored silently (no sign-in form)
    await nav(ana.page, others[0]);
    await ana.page.reload({ waitUntil: "domcontentloaded" });
    const restored = await ana.page.locator(`text=${mySku}`).first().waitFor({ timeout: 60_000 }).then(() => true, () => false);
    check(g, "after a reload the session is restored silently (prompt=none) on the same page", restored && new URL(ana.page.url()).pathname === `/${others[0]}` && !(await ana.page.locator("#username").count()), ana.page.url());
    // delete through the CRUD microfrontend
    await nav(ana.page, crud);
    await ana.page.locator(`[data-pso="products"] li:has-text("${mySku}") button:has-text("Delete")`).first().click();
    check(g, "DELETE removes the product", await ana.page.locator(`[data-pso="products"] >> text=${mySku}`).first().waitFor({ state: "detached", timeout: 20_000 }).then(() => true, () => false));
    // token refresh, in EACH shell (the Angular and the Vue lifecycle are validated separately): Keycloak access tokens live 5 minutes; the
    // shell refreshes 30 s before expiry in the background (no navigation, no sign-in form) and every microfrontend's next API call carries the
    // new token, so the authenticated context reaches the mounted Angular, Vue and React microfrontends
    {
      const bearer = (r) => r.auth.replace(/^Bearer /, "");
      const apiCalls = (from) => ana.requests.slice(from).filter((r) => r.url.startsWith(`${origin}/api/`) && r.auth);
      await nav(ana.page, crud); await ana.page.locator('[data-pso="products"]').waitFor({ timeout: 20_000 });
      const before = ana.requests.length, navBefore = ana.navigations.length;
      const oldToken = bearer(apiCalls(0).at(-1) ?? { auth: "" });
      ana.refreshedAt = 0;
      const refreshed = await (async () => { const end = Date.now() + 320_000; while (Date.now() < end) { if (ana.refreshedAt > before) return true; await sleep(1000); } return false; })();
      await sleep(500); // the client adopts the new token when it handles the answer
      check(g, "the access token is refreshed before it expires (refresh_token grant)", refreshed);
      check(g, "the refresh happens in the background: no page navigation and no sign-in form", ana.navigations.length === navBefore && !(await ana.page.locator("#username").count()), ana.navigations.slice(navBefore).join(" "));
      const afterRefresh = ana.requests.length;
      for (const d of [...others, crud]) { await nav(ana.page, d); await ana.page.locator(`text=Desk`).first().waitFor({ timeout: 30_000 }).catch(() => undefined); }
      await ana.page.locator('[data-pso="products"]').waitFor({ timeout: 20_000 });
      const later = apiCalls(afterRefresh);
      const fresh = later.length > 0 && later.every((r) => bearer(r) && bearer(r) !== oldToken);
      check(g, `after the refresh every microfrontend API call carries the new token (${later.length} calls, ${fw} shell)`, fresh, `${later.length} calls; old token on: ${later.filter((r) => bearer(r) === oldToken).map((r) => `${r.method} ${new URL(r.url).pathname}`).join(", ")}`);
      check(g, "API calls keep working with the refreshed token", !(await ana.page.locator('[data-pso="problem"]').count()) && ana.errors.length === 0, ana.errors.slice(0, 2).join(" | "));
      await shot(ana.page, `${host}-05b-after-token-refresh`);
    }
    // sign-out: Keycloak session ended, a protected route asks to sign in again
    // the click starts a redirect chain (provider logout, back to the shell, sign-in page): its outcome is checked below, not awaited by the click
    await ana.page.click("header button:has-text('Sign out')", { noWaitAfter: true });
    await ana.page.waitForURL((u) => u.origin === origin, { timeout: 60_000 }).catch(() => undefined);
    await ana.page.goto(`${origin}/${crud}`, { waitUntil: "domcontentloaded" });
    await ana.page.locator("button:has-text('Continue'), #username").first().waitFor({ timeout: 60_000 }).catch(() => undefined);
    check(g, "after sign-out a protected route asks to sign in again (the provider session is gone too)", /\/login/.test(new URL(ana.page.url()).pathname) || new URL(ana.page.url()).origin === AUTH, ana.page.url());
    check(g, "no page error during ana's session", ana.errors.length === 0, ana.errors.slice(0, 3).join(" | "));
    check(g, "the access token never reaches storage", await ana.page.evaluate(() => !/eyJ[\w-]+\.[\w-]+\./.test(JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }))));
    await ana.ctx.close();

    // bob: may read, not write; the service enforces it whatever the browser shows
    const bob = await session(`${host}-bob`);
    await signIn(bob, origin, "bob");
    await nav(bob.page, crud);
    await bob.page.fill('[data-pso="create-form"] input[name="sku"]', `${sku}-BOB`);
    await bob.page.fill('[data-pso="create-form"] input[name="name"]', "Not allowed");
    await bob.page.fill('[data-pso="create-form"] input[name="price"]', "1.00");
    await bob.page.click('[data-pso="create-form"] button[type="submit"]');
    const denied = await bob.page.locator('[data-pso="problem"]').first().textContent({ timeout: 20_000 }).catch(() => "");
    check(g, "a user without products:write is refused by the service (403 problem), even from an authenticated shell", /^403\b/.test(denied ?? ""), denied);
    await shot(bob.page, `${host}-05-permission-denied`);
    await bob.ctx.close();
  }

  // independent publication and rollback of one microfrontend (the shells are not rebuilt)
  const meiDir = join(ws, "frontends", "modules", "mei-pvung");
  const page = join(meiDir, "src", "pages", "HomePage.vue");
  const original = readFileSync(page, "utf8");
  writeFileSync(page, original.replace(">Pvung</h1>", ">Pvung (release 1.1.0)</h1>"));
  try { must(`frontend:build mei-pvung --version ${V2}`, pso("frontend:build", "mei-pvung", "--env", "local", "--version", V2)); } finally { writeFileSync(page, original); }
  must(`frontend:publish mei-pvung (${V2})`, pso("frontend:publish", "mei-pvung", "--env", "local", "--version", V2));
  const s = await session("release");
  await signIn(s, ORIGIN.ng, "ana", "/pvung");
  check("releases", "a new microfrontend release is live in the Angular shell without rebuilding it", await s.page.locator("text=(release 1.1.0)").first().waitFor({ timeout: 60_000 }).then(() => true, () => false));
  await shot(s.page, "06-mei-release-1.1.0");
  // the release to return to: this run's V1, or (--skip-up: V1 was not published by this run) the newest base release on the site
  const rel = JSON.parse(pso("frontend:releases", "mei-pvung", "--env", "local", "--json").out || "{}").microfrontends?.find((m) => m.name === "mei-pvung");
  const base = rel?.versions?.includes(V1) ? V1 : [...(rel?.versions ?? [])].filter((v) => /^1\.0\.\d+$/.test(v)).sort((a, b) => Number(a.split(".")[2]) - Number(b.split(".")[2])).pop();
  must(`frontend:rollback mei-pvung --to ${base}`, pso("frontend:rollback", "mei-pvung", "--env", "local", "--to", base));
  await s.page.reload({ waitUntil: "domcontentloaded" });
  const back = await s.page.locator("h1:has-text('Pvung')").first().waitFor({ timeout: 60_000 }).then(() => true, () => false);
  check("releases", "the rollback restores the previous release", back && !(await s.page.locator("text=(release 1.1.0)").count()));
  await s.ctx.close();
} finally {
  await browser.close();
}

// ---------------------------------------------------------------------------------------------------------------------------------
// 2. the distributed trace of the product creation

await sleep(8000);
const jaeger = async (path) => { const r = await fetch(`http://127.0.0.1:16686${path}`); return r.ok ? r.json() : { data: [] }; };
const services = (await jaeger("/api/services")).data ?? [];
check("tracing", "the collector received spans from the orchestrator and the five runtimes", ["gateway", "billing", "catalog", "intelligence", "reports", "inventory"].every((x) => services.includes(x)), JSON.stringify(services));
const traces = (await jaeger(`/api/traces?service=billing&operation=${encodeURIComponent("POST /billing/products")}&limit=50&lookback=2h`)).data ?? [];
const procName = (t, sp) => t.processes[sp.processID]?.serviceName;
const full = traces.map((t) => ({ t, names: new Set(t.spans.map((sp) => procName(t, sp))) })).sort((a, b) => b.names.size - a.names.size)[0];
const want = ["gateway", "billing", "catalog", "intelligence", "reports", "inventory"];
if (full) {
  const t = full.t;
  writeFileSync(join(out, "trace.json"), JSON.stringify(t, null, 2));
  check("tracing", `one trace spans the orchestrator, billing and the consumers (${[...full.names].sort().join(", ")})`, want.every((x) => full.names.has(x)), [...full.names].join(", "));
  const byId = new Map(t.spans.map((sp) => [sp.spanID, sp]));
  const parentSvc = (sp) => { const ref = (sp.references ?? []).find((r) => r.refType === "CHILD_OF"); return ref ? procName(t, byId.get(ref.spanID) ?? { processID: "" }) : undefined; };
  const serverBilling = t.spans.find((sp) => procName(t, sp) === "billing" && (sp.tags ?? []).some((x) => x.key === "span.kind" && x.value === "server"));
  check("tracing", "the billing (.NET) server span is a child of the orchestrator's span (W3C traceparent over mutual TLS)", serverBilling && parentSvc(serverBilling) === "gateway", serverBilling ? parentSvc(serverBilling) : "no billing server span");
  const tag = (sp, k) => (sp.tags ?? []).find((x) => x.key === k)?.value;
  for (const c of ["catalog", "intelligence", "reports", "inventory"]) {
    const sp = t.spans.find((x) => procName(t, x) === c && x.operationName === "products process");
    check("tracing", `the ${c} consumer span continues the trace of the request that published the event (parent in billing)`, !!sp && parentSvc(sp) === "billing", sp ? `${sp.operationName} parent ${parentSvc(sp)}` : "no consumer span");
  }
  // Spring Boot (catalog) as a producer, inside its consumer span: the outbox relay and a direct publication, both continued by native consumers
  const catalogConsumer = t.spans.find((x) => procName(t, x) === "catalog" && x.operationName === "products process");
  const catalogProducers = t.spans.filter((x) => procName(t, x) === "catalog" && x.operationName === "catalog publish");
  const relay = catalogProducers.find((x) => String(tag(x, "pso.outbox")) === "true"), direct = catalogProducers.find((x) => tag(x, "pso.outbox") === undefined);
  const parentId = (sp) => (sp.references ?? []).find((r) => r.refType === "CHILD_OF")?.spanID;
  check("tracing", "catalog (Spring): the Dispatch consumer span is a CONSUMER span with the messaging attributes", catalogConsumer && tag(catalogConsumer, "span.kind") === "consumer" && tag(catalogConsumer, "messaging.system") === "pso-dispatch" && tag(catalogConsumer, "pso.event.type") === "billing.product-created", JSON.stringify(catalogConsumer?.tags ?? []).slice(0, 300));
  check("tracing", "catalog (Spring): its transactional outbox relay span continues the trace of the handler that stored the event", relay && tag(relay, "span.kind") === "producer" && parentId(relay) === catalogConsumer?.spanID, relay ? `parent ${parentId(relay)}` : catalogProducers.map((x) => JSON.stringify(x.tags)).join(" ").slice(0, 300));
  check("tracing", "catalog (Spring): its direct publication span is a child of the handler's span", direct && tag(direct, "span.kind") === "producer" && parentId(direct) === catalogConsumer?.spanID, direct ? `parent ${parentId(direct)}` : "no direct producer span");
  const indexed = t.spans.find((x) => procName(t, x) === "intelligence" && x.operationName === "catalog process");
  // the outbox stores the context of the code that stored the event (the handler's span); the relay span is its sibling
  check("tracing", "intelligence (FastAPI) consumes catalog.product-indexed (Spring outbox) as a child of the Spring handler that stored it", indexed && parentId(indexed) === catalogConsumer?.spanID && parentId(relay ?? {}) === catalogConsumer?.spanID, indexed ? `parent ${parentId(indexed)} (${parentSvc(indexed)})` : "no span");
  const seen = t.spans.find((x) => procName(t, x) === "inventory" && x.operationName === "catalog process");
  check("tracing", "inventory (Laravel) consumes catalog.product-seen (Spring direct) as a child of the Spring producer span", seen && parentId(seen) === direct?.spanID, seen ? `parent ${parentId(seen)} (${parentSvc(seen)})` : "no span");
  const traceId = t.traceID;
  // Laravel and Django consume in their worker container (pso:work, pso_worker); the others in the service container
  const names = docker("ps", "--format", "{{.Names}}").stdout.split("\n");
  for (const c of ["billing", "catalog", "intelligence", "reports", "inventory"]) {
    const container = names.find((n) => n.endsWith(`-${c}-worker-1`)) ?? names.find((n) => n.endsWith(`-${c}-1`)) ?? c;
    const l = docker("logs", container); const logs = `${l.stdout}${l.stderr}`; // PHP workers log to stderr
    check("tracing", `${c}: log lines carry the trace id (correlation of traces and structured logs)`, logs.includes(traceId), `trace ${traceId}`);
  }
} else check("tracing", "a trace of POST /products exists in billing", false, JSON.stringify(traces.length));

if (!flag("keep")) docker("rm", "-f", "pso-otel");
const failed = results.filter((r) => !r.ok);
writeFileSync(join(out, "results.json"), JSON.stringify({ date: new Date().toISOString(), checks: results.length, passed: results.length - failed.length, failed: failed.length, results, limitations }, null, 2));
for (const l of limitations) console.log(`LIMITATION  ${l.name}: ${l.detail}`);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; FAILED: ${failed.map((f) => `[${f.group}] ${f.name}`).join("; ")}` : ""}`);
process.exit(failed.length ? 1 : 0);
