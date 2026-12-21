import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { locateKit, vendorKit, PSO_SDK_VERSION } from "../src/runtimes/sdk.ts";
import { tmp } from "./helpers.ts";

/** The development kit is found in the organized dependency/ layout (kit.json + roots) and in the former sdk/<version> layout. */
const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

function kit(layout: "dependency" | "legacy"): string {
  const d = tmp("pso-kit-"); dirs.push(d);
  const files: Record<string, string> = {};
  const put = (dir: string, key: string, name: string, body: string) => { mkdirSync(join(d, ...dir.split("/")), { recursive: true }); writeFileSync(join(d, ...dir.split("/"), name), body); files[`${key}/${name}`] = sha(body); };
  if (layout === "dependency") {
    put("dotnet/nuget", "nuget", "Pso.AspNetCore.0.3.0.nupkg", "nupkg");
    put("python/wheels", "python", "pso_sdk-0.3.0-py3-none-any.whl", "wheel");
    writeFileSync(join(d, "kit.json"), JSON.stringify({ version: PSO_SDK_VERSION, roots: { nuget: "dotnet/nuget", composer: "php/composer", python: "python/wheels" }, files }));
  } else {
    put("nuget", "nuget", "Pso.AspNetCore.0.3.0.nupkg", "nupkg");
    writeFileSync(join(d, "manifest.json"), JSON.stringify({ version: PSO_SDK_VERSION, files }));
  }
  return d;
}

test("the organized dependency/ layout: kit.json maps each ecosystem to its directory, and the recorded keys stay <ecosystem>/<file>", () => {
  const dir = kit("dependency");
  const found = locateKit({ PSO_SDK_DIR: dir });
  assert.equal(found?.dir, dir);
  assert.equal(found?.roots.nuget, "dotnet/nuget");
  const proj = tmp("pso-kit-proj-"); dirs.push(proj);
  const r = vendorKit(proj, "nuget", { PSO_SDK_DIR: dir });
  assert.deepEqual(r.files, ["nuget/Pso.AspNetCore.0.3.0.nupkg"]);
  assert.equal(readFileSync(join(proj, ".pso", "vendor", "nuget", "Pso.AspNetCore.0.3.0.nupkg"), "utf8"), "nupkg");
  const mark = JSON.parse(readFileSync(join(proj, ".pso", "vendor", "nuget", ".pso-kit.json"), "utf8")) as { files: Record<string, string> };
  assert.deepEqual(Object.keys(mark.files), ["nuget/Pso.AspNetCore.0.3.0.nupkg"], "a workspace vendored from the former layout is recognised as current");
  assert.equal(vendorKit(proj, "nuget", { PSO_SDK_DIR: dir }).refreshed, false, "idempotent");
});

test("the former packaged layout sdk/<version>/ with manifest.json is still read (installations made before dependency/)", () => {
  const dir = kit("legacy");
  const proj = tmp("pso-kit-proj-"); dirs.push(proj);
  vendorKit(proj, "nuget", { PSO_SDK_DIR: dir });
  assert.ok(existsSync(join(proj, ".pso", "vendor", "nuget", "Pso.AspNetCore.0.3.0.nupkg")));
});

test("a kit file that does not match its manifest is refused with what to do", () => {
  const dir = kit("dependency");
  writeFileSync(join(dir, "python", "wheels", "pso_sdk-0.3.0-py3-none-any.whl"), "tampered");
  const proj = tmp("pso-kit-proj-"); dirs.push(proj);
  assert.throws(() => vendorKit(proj, "python", { PSO_SDK_DIR: dir }), /damaged: python\/pso_sdk-0\.3\.0-py3-none-any\.whl does not match its manifest/);
});

test("the framework checkout's dependency/ is found without PSO_SDK_DIR", () => {
  const found = locateKit({});
  if (!found) return; // a checkout where the kit was not built (node support/scripts/build-sdks.mjs)
  assert.equal(found.version, PSO_SDK_VERSION);
  assert.ok(Object.keys(found.files).every((k) => /^(nuget|composer|python|cargo)\//.test(k)));
});
