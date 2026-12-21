// Screenshots for the tutorials, taken from PSO Studio on a workspace whose stack is RUNNING (pso docker:up), so the pictures show real
// health, real answers and real data. Nothing here is simulated: a request shown in a picture was sent through the edge by Studio's API
// Client with the workspace's development users.
//
//   node support/scripts/capture-tutorial-screenshots.mjs --workspace <dir> --set <name> [--out <dir>]
//
// Sets:
//   application  the workspace of "Build your first application" (catalog + gateway, Keycloak, users ana and bob:products:read)
//   services     the workspace of "Call another service" (catalog, orders and gateway)
//   events       the workspace of "Event-driven" (Dispatch installed, events declared)
//   studio       the other Studio pages, on the workspace of "application"
//   frontend     a workspace with a shell (FEI) and microfrontends (MEI)
//
// Run from the repository root after `npx tsc -b packages/cli`. Chrome or Edge must be installed.
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { startStudio } from "../../packages/cli/dist/studio.js";

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const workspace = flag("workspace");
const set = flag("set");
const output = resolve(flag("out") ?? "packages/cli/portal/assets/screenshots");
if (!workspace || !set) { console.error("usage: capture-tutorial-screenshots.mjs --workspace <dir> --set application|services|events|studio|frontend [--out <dir>]"); process.exit(2); }

const VIEWPORT = { width: 1440, height: 900 };
let browser, studio, page;

async function open(view) {
  await page.goto(`${studio.url}#/${view}`, { waitUntil: "load" });
  await page.waitForTimeout(2500); // Studio polls; there is no network idle
}

async function shot(file, scrollTo, clipHeight) {
  if (scrollTo) {
    const target = page.locator(scrollTo).first();
    if (await target.count() === 0) throw new Error(`${file}: ${scrollTo} is not on the page`);
    await target.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await page.evaluate(() => window.scrollBy(0, -72)); // keep the heading clear of the sticky top bar
    await page.waitForTimeout(300);
  }
  await page.screenshot({ path: join(output, file), animations: "disabled", ...(clipHeight ? { clip: { x: 0, y: 0, width: VIEWPORT.width, height: clipHeight } } : {}) });
  console.log(`captured ${file}`);
}

/** Sends one request with the API Client and waits for its answer; returns the status line Studio shows. */
async function send({ method, path, user, body }) {
  await open("api-client");
  const target = page.locator('select[aria-label="Target"]');
  const edge = await target.locator("option", { hasText: "through the edge" }).first().getAttribute("value");
  if (edge) await target.selectOption(edge);
  await page.locator('select[aria-label="Method"]').selectOption(method);
  await page.locator('input[aria-label="Path"]').fill(path);
  await page.locator('select[aria-label="Authentication"]').selectOption(user ? "dev-user" : "none");
  if (user) {
    const users = page.locator('select[aria-label="Development user"]');
    const value = await users.locator("option", { hasText: `${user} (` }).first().getAttribute("value");
    await users.selectOption(value ?? user);
  }
  if (body !== undefined) {
    await page.locator("summary", { hasText: /^Body$/ }).click().catch(() => {});
    await page.locator('select[aria-label="Body"]').selectOption("json");
    await page.locator('textarea[aria-label="Body"]').fill(JSON.stringify(body, null, 2));
  }
  await page.getByRole("button", { name: "Send" }).click();
  const status = page.locator(".response-body").first();
  await status.waitFor({ timeout: 60_000 });
  await page.waitForTimeout(500);
}

const SETS = {
  async application() {
    await open("overview");
    await shot("tutorial-overview-running.png");
    await open("routes");
    await shot("tutorial-routes.png");
    await open("security");
    await shot("tutorial-security.png");

    const sku = `KB-${Date.now() % 100000}`;
    await send({ method: "POST", path: "/products", user: "ana", body: { sku, name: `Keyboard ${sku}`, price: "49.90", active: true } });
    await shot("tutorial-api-client-201.png", "text=Response");
    await send({ method: "POST", path: "/products", user: "bob", body: { sku: `${sku}-B`, name: "Mouse", price: "19.90", active: true } });
    await shot("tutorial-api-client-403.png", "text=Response");
    await send({ method: "GET", path: "/products?page=0&size=5&sort=name,asc", user: "bob" });
    await shot("tutorial-api-client-list.png", "text=Response");

    await open("containers");
    await shot("tutorial-containers.png");
    await page.getByRole("button", { name: "gateway", exact: true }).first().click();
    await page.waitForTimeout(3000);
    await shot("tutorial-container-log.png", "text=Log");
    await open("deployment");
    await shot("tutorial-deployment.png", undefined, 540);
  },
  async services() {
    await open("overview");
    await shot("tutorial-services-overview.png");
    // an order checks its product with catalog: create a product, then order it (orders calls catalog with the caller's token)
    const sku = `KB-${Date.now() % 100000}`;
    await send({ method: "POST", path: "/products", user: "ana", body: { sku, name: `Keyboard ${sku}`, price: "49.90", active: true } });
    const product = JSON.parse(await page.locator(".response-body").first().innerText());
    await send({ method: "POST", path: "/orders", user: "ana", body: { productId: product.id, quantity: 2 } });
    await shot("tutorial-services-order-201.png", "text=Response");
    await send({ method: "POST", path: "/orders", user: "ana", body: { productId: "00000000-0000-0000-0000-000000000000", quantity: 1 } });
    await shot("tutorial-services-order-404.png", "text=Response");
    await open("containers");
    await page.getByRole("button", { name: "orders", exact: true }).first().click();
    await page.waitForTimeout(3000);
    await page.locator(".log-view").evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await shot("tutorial-services-orders-log.png", "text=Log");
  },
  async studio() {
    for (const [view, file] of [["services", "studio-services.png"], ["infrastructure", "studio-infrastructure.png"], ["certificates", "studio-certificates.png"], ["hosts", "studio-hosts.png"], ["diagnostics", "studio-diagnostics.png"], ["observability", "studio-observability.png"], ["testing", "studio-testing.png"], ["modules", "studio-modules.png"]]) {
      await open(view);
      await shot(file);
    }
  },
  async frontend() {
    await open("frontend");
    await shot("studio-frontend.png");
  },
  async events() {
    await open("dispatch");
    await shot("tutorial-dispatch.png");
  },
};

try {
  if (!SETS[set]) throw new Error(`unknown set "${set}" (${Object.keys(SETS).join(", ")})`);
  mkdirSync(output, { recursive: true });
  studio = await startStudio({ root: resolve(workspace) });
  for (const channel of ["chrome", "msedge"]) {
    try { browser = await chromium.launch({ channel }); break; } catch { /* try the next installed browser */ }
  }
  if (!browser) throw new Error("Chrome or Edge is required to capture screenshots");
  const context = await browser.newContext({ viewport: VIEWPORT, colorScheme: "light", deviceScaleFactor: 1 });
  page = await context.newPage();
  await SETS[set]();
} finally {
  await browser?.close();
  await studio?.close();
}
