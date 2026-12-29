#!/usr/bin/env node
// Creates the cross-framework reference workspace: one orchestrator, three shells (React, Angular, Vue) and, for every shell, one
// microfrontend of each framework (9 host/module combinations), all through the public CLI. Then installs every project.
// Usage: node support/scripts/reference/create-frontend-matrix.mjs <dir> [--no-install]
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { outputPath } from "../lib/outputs.mjs";

const repo = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const cli = join(repo, "packages", "cli", "bin", "pso.js");
const target = resolve(process.argv[2] ?? outputPath("builds", "frontend-matrix"));
const install = !process.argv.includes("--no-install");
export const FRAMEWORKS = ["react", "angular", "vue"];
export const short = { react: "re", angular: "an", vue: "vu" };
export const combos = FRAMEWORKS.flatMap((host) => FRAMEWORKS.map((mei) => ({ host, mei, fei: `fei-h${host}`, name: `mei-${short[mei]}in${short[host]}`, domain: `${short[mei]}in${short[host]}` })));

const pso = (cwd, ...args) => {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`pso ${args.join(" ")} failed:\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
};

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/").replace(/^\//, "")}` || process.argv[1]?.endsWith("create-frontend-matrix.mjs")) {
  if (existsSync(target)) rmSync(target, { recursive: true, force: true });
  const parent = resolve(target, ".."), name = target.slice(parent.length + 1);
  pso(parent, "create", "workspace", name);
  pso(target, "create", "orchestrator", "gateway", "--runtime", "pso");
  for (const h of FRAMEWORKS) console.log(pso(target, "create", "fei", `h${h}`, "--framework", h).split("\n").find((l) => l.startsWith("registered")));
  for (const c of combos) console.log(pso(target, "create", "mei", c.domain, "--host", c.fei, "--framework", c.mei, "--register", "--scopes", `${c.domain}:read`).split("\n").find((l) => l.startsWith("registered")));
  if (install) {
    const dirs = [...FRAMEWORKS.map((h) => join(target, "frontends", `fei-h${h}`)), ...combos.map((c) => join(target, "frontends", "modules", c.name))];
    for (const d of dirs) {
      const r = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["install", "--no-audit", "--no-fund"], { cwd: d, encoding: "utf8", shell: process.platform === "win32" });
      console.log(`npm install ${d.slice(target.length + 1)}: ${r.status === 0 ? "ok" : `FAILED\n${r.stderr}`}`);
      if (r.status !== 0) process.exit(1);
    }
  }
  console.log(`workspace: ${target}`);
}
