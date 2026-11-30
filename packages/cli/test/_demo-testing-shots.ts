// Not a test: opens the Studio Testing Center of a real workspace in a real browser and saves screenshots (desktop and mobile, dark and
// light), plus an accessibility/contrast scan. With --run, it starts a real test run from the page, captures the live progress, waits for
// the end and captures the result (failures with their source excerpt expanded).
// Usage: node test/_demo-testing-shots.ts <workspace> <outDir> [--run <project>] [--run-id <id>]
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { startStudio } from "../src/studio.ts";

const [root, out, ...rest] = process.argv.slice(2);
const flag = (n: string): string | undefined => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
mkdirSync(out!, { recursive: true });
const studio = await startStudio({ root: root!, testing: true });
const AXE = readFileSync(join(process.cwd(), "node_modules", "axe-core", "axe.min.js"), "utf8");
let browser;
for (const channel of ["chrome", "msedge"]) { try { browser = await chromium.launch({ channel }); break; } catch { /* next */ } }
if (!browser) throw new Error("no browser");

async function scan(page: Page, tag: string): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
  await page.addScriptTag({ content: AXE });
  const res = await page.evaluate(async () => { const r = await (globalThis as any).axe.run(document, { runOnly: ["color-contrast", "scrollable-region-focusable", "aria-allowed-role", "aria-required-children", "aria-required-parent", "label", "button-name"] }); return r.violations.map((v: any) => `${v.id}: ${v.nodes.length} (${v.nodes.slice(0, 2).map((n: any) => n.target.join(" ")).join(" | ")})`); });
  console.log(tag, "page-overflow:", overflow, "axe:", JSON.stringify(res));
}
async function open(w: number, h: number, theme: "dark" | "light", hash: string): Promise<{ page: Page; close: () => Promise<void> }> {
  // bypassCSP only so the accessibility scanner can be injected: Studio's own CSP stays as served
  const ctx = await browser!.newContext({ viewport: { width: w, height: h }, colorScheme: theme, bypassCSP: true });
  const page = await ctx.newPage();
  await page.goto(studio.url);
  await page.evaluate((t) => { try { localStorage.setItem("pso-studio-theme", t); } catch { /* */ } }, theme);
  await page.goto(new URL(`/#/testing${hash}`, studio.url).href);
  await page.waitForSelector("h1:has-text('Testing')");
  await page.waitForLoadState("networkidle");
  return { page, close: () => ctx.close() };
}

const runId = flag("--run-id");
const hash = runId ? `/${runId}` : "";
for (const [name, w, h, theme] of [["desktop-dark", 1440, 900, "dark"], ["desktop-light", 1440, 900, "light"], ["mobile-dark", 390, 844, "dark"], ["mobile-light", 390, 844, "light"]] as const) {
  const { page, close } = await open(w, h, theme, hash);
  await page.screenshot({ path: join(out!, `testing-${name}-top.png`) });
  await page.screenshot({ path: join(out!, `testing-${name}-full.png`), fullPage: true });
  const failure = page.locator(".diag-card").first();
  if (await failure.count()) {
    const btn = failure.getByRole("button", { name: "Show source" });
    if (await btn.count()) { await btn.click(); await page.waitForSelector(".src-line.hit"); }
    await failure.scrollIntoViewIfNeeded();
    await failure.screenshot({ path: join(out!, `testing-${name}-failure.png`) });
  }
  await scan(page, `testing-${name}`);
  await close();
}

const runProject = flag("--run");
if (runProject) {
  const { page, close } = await open(1440, 900, "dark", "");
  await page.locator("select[aria-label='Project']").selectOption(runProject);
  await page.getByRole("button", { name: "Run tests" }).click();
  await page.waitForSelector("text=project run(s) finished");
  await page.waitForTimeout(2500);
  await page.locator("section.panel").filter({ hasText: "Runs pso test in this workspace" }).screenshot({ path: join(out!, "testing-live-progress.png") });
  // when the run ends, the page opens its result (#/testing/<run id>)
  await page.waitForURL(/#\/testing\/\d{14}-[0-9a-f]{8}$/, { timeout: 600_000 });
  await page.waitForSelector("h2:has-text('Run ')");
  await page.waitForTimeout(1500);
  await page.screenshot({ path: join(out!, "testing-after-live-run.png"), fullPage: true });
  await close();
}
await browser.close(); await studio.close();
