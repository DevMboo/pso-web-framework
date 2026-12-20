import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PSO_FAVICON_SVG } from "../../frontend/src/node.ts";

// One identity for everything PSO shows: the documentation is the reference (its favicon and its palette).
const cli = join(dirname(fileURLToPath(import.meta.url)), "..");
const packages = join(cli, "..");
const read = (...p: string[]) => readFileSync(join(...p), "utf8");
const svg = (s: string) => s.replace(/>\s+</g, "><").trim();
const official = read(cli, "portal", "assets", "favicon.svg");

test("every generated FEI and the standalone page of a MEI use the PSO logo as favicon", () => {
  for (const t of ["fei", "fei-vue", "fei-angular"]) {
    assert.equal(read(cli, "templates", t, "public", "favicon.svg"), official, `${t}/public/favicon.svg is the official favicon`);
    assert.match(read(cli, "templates", t, "index.html"), /<link rel="icon" type="image\/svg\+xml" href="favicon\.svg" \/>/);
  }
  assert.equal(svg(PSO_FAVICON_SVG), svg(official), "the favicon embedded in @pso/frontend is the official one");
  assert.match(read(packages, "frontend", "src", "node.ts"), /<title>\$\{def\.name\} \(standalone\)<\/title><link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,\$\{encodeURIComponent\(PSO_FAVICON_SVG\)\}"\/>/);
});

test("Studio and the default FEI theme use the documentation's accent: the colors of the logo", () => {
  const portal = read(cli, "portal", "assets", "portal.css");
  const pink = /--pso-pink: (#[0-9a-f]{6})/.exec(portal)![1]!;
  const periwinkle = /--pso-periwinkle: (#[0-9a-f]{6})/.exec(portal)![1]!;
  assert.ok(official.includes(pink) && official.includes(periwinkle), "the palette is the logo's");

  const studio = read(cli, "studio", "css", "studio.css");
  assert.ok(studio.includes(`--pso-pink: ${pink}; --pso-periwinkle: ${periwinkle};`));
  assert.match(studio, /--color-accent: var\(--pso-pink\);/, "dark accent as in the documentation");
  assert.match(studio, /--color-accent: color-mix\(in oklab, var\(--pso-pink\) 68%, black\);/, "light accent as in the documentation");

  for (const pkg of ["frontend-react", "frontend-client"]) {
    const shell = read(packages, pkg, "styles", "shell.css");
    assert.ok(shell.includes(`--pso-brand: color-mix(in oklab, ${pink} 68%, black);`), `${pkg}: light brand`);
    assert.ok(shell.includes(`--pso-brand: ${pink};`), `${pkg}: dark brand`);
  }
  assert.equal(read(packages, "frontend-react", "styles", "shell.css"), read(packages, "frontend-client", "styles", "shell.css"), "React and Vue/Angular shells are the same file");

  // the edge's error page (502, 503, ... in front of an application) uses the same palette, in hex for every browser
  const edge = read(packages, "infra", "edge", "page.html");
  assert.ok(edge.includes("--accent:#893f67}"), "light accent: the documentation's (pink 68% with black)");
  assert.ok(edge.includes(`--accent:${pink}}}`), "dark accent: the pink of the logo");
  assert.ok(!/#1d4ed8|#9db8ff/.test(edge), "no blue of its own");
});
