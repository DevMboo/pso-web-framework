// The npm override that keeps @vue/test-utils -> js-beautify on patched glob/minimatch (Dependabot advisories on glob <= 15.0.4 and
// minimatch <= 11.0.7): the framework's own root, the Vue templates and `pso testing:install` must carry the same one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FRONTEND_TEST_OVERRIDES } from "../src/testing/install.ts";

const root = join(import.meta.dirname, "..", "..", "..");
const pkg = (rel: string): Record<string, any> => JSON.parse(readFileSync(join(root, rel), "utf8").replace(/\{\{\w+\}\}/g, "0.0.0")) as Record<string, any>;

test("the Vue templates and testing:install carry the framework's own js-beautify override", () => {
  const own = pkg("package.json").overrides["js-beautify"];
  assert.deepEqual(own, { glob: "^15.0.8", editorconfig: "^4.0.3" });
  assert.deepEqual(FRONTEND_TEST_OVERRIDES["vue"]!["js-beautify"], own);
  for (const t of ["fei-vue", "mei-vue"]) {
    const p = pkg(`packages/cli/templates/${t}/package.json`);
    assert.ok(p.devDependencies["@vue/test-utils"], `${t} still brings @vue/test-utils`);
    assert.deepEqual(p.overrides["js-beautify"], own, t);
  }
});

test("the lockfiles have a minimatch without GHSA-p9q2-3w37-w9wr (11.0.25 or newer)", () => {
  for (const d of [".", ...["fei-chat", "modules/mei-rooms", "modules/mei-conversation"].map((x) => `support/fixtures/pso-chat-vue/frontends/${x}`)]) {
    const lock = pkg(`${d}/package-lock.json`).packages as Record<string, { version: string }>;
    const found = Object.entries(lock).filter(([k]) => k.endsWith("node_modules/minimatch"));
    assert.ok(found.length, `${d}: minimatch is locked`);
    for (const [k, v] of found) assert.ok(v.version.localeCompare("11.0.25", "en", { numeric: true }) >= 0, `${d}: ${k} ${v.version}`);
  }
});

test("the Vue chat fixture locks the patched glob and minimatch", () => {
  for (const d of ["fei-chat", "modules/mei-rooms", "modules/mei-conversation"]) {
    const lock = pkg(`support/fixtures/pso-chat-vue/frontends/${d}/package-lock.json`).packages as Record<string, { version: string }>;
    const major = (n: string): number => Number(lock[`node_modules/${n}`]!.version.split(".")[0]);
    assert.ok(major("glob") >= 15, `${d}: glob ${lock["node_modules/glob"]!.version}`);
    assert.ok(major("minimatch") >= 11, `${d}: minimatch ${lock["node_modules/minimatch"]!.version}`);
  }
});

test("ws without GHSA-rx28-c24h-x234 and GHSA-w7p6-25gg-jppr: the Channels server, the framework and every new frontend ask for 8.23.2 or newer", () => {
  assert.equal(pkg("packages/channels/package.json").dependencies["ws"], "^8.23.2");
  const own = pkg("package.json").overrides["@module-federation/dts-plugin"];
  assert.deepEqual(own, { ws: "^8.23.2" });
  for (const t of ["fei", "mei", "fei-vue", "mei-vue", "fei-angular", "mei-angular"]) assert.deepEqual(pkg(`packages/cli/templates/${t}/package.json`).overrides["@module-federation/dts-plugin"], own, t);
  const lock = pkg("package-lock.json").packages as Record<string, { version: string }>;
  for (const [k, v] of Object.entries(lock)) if (k.endsWith("node_modules/ws")) assert.ok(v.version.localeCompare("8.23.2", "en", { numeric: true }) >= 0, `${k} ${v.version}`);
});
