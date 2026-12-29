import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { INFRA_IGNORE_FILE, ROOT_IGNORE_BLOCK } from "@pso/infra";
import { ignoredByGit, ignoredByRules } from "../src/commands-security.ts";
import { pso, tmp } from "./helpers.ts";

/**
 * SEC001 (private key not ignored by Git) must agree with Git. Before 0.3.2 the check read only the root .gitignore and did not understand
 * negation, so every key of the .infra/ allow-list (`.infra/*`, `!.infra/custom/`) was reported as committed-to-be.
 */
const PATHS = [
  ".infra/identity/dev/signing-key.pem", ".infra/ca/local/ca.key", ".infra/custom/host/up.sh", ".infra/dispatch/redis.compose.yml", ".infra/state.json", ".infra/.gitignore",
  "keys/k1.private.pem", "keys/k1.public.pem", "a/b/app.log", "keep.log", "rootonly.txt", "sub/rootonly.txt", "docs/x/y/secret.md", "docs/secret.md",
  "svc/.env", "svc/build/out.js", "other/.env", "gw/node_modules/x/index.js", ".pso/registry.json", "svc/.pso/generated/a.ts", "src/main.ts",
];
function tree(): string {
  const root = mkdtempSync(join(tmpdir(), "pso-gitignore-"));
  const put = (r: string, t = "x\n") => { const f = join(root, ...r.split("/")); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, t); };
  put(".gitignore", `node_modules\ndist\ntarget\n.pso/\nkeys/*.private.pem\n*.log\n!keep.log\n/rootonly.txt\ndocs/**/secret.md\n${ROOT_IGNORE_BLOCK.join("\n")}\n`);
  put(".infra/.gitignore", INFRA_IGNORE_FILE);
  put("svc/.gitignore", ".env\nbuild/\n");
  for (const p of PATHS) if (p !== ".infra/.gitignore") put(p);
  return root;
}
const hasGit = spawnSync("git", ["--version"], { windowsHide: true }).status === 0;

test("the .gitignore evaluation without Git gives Git's answer: allow-list, negation, anchors, **, directory patterns, nested files", { skip: !hasGit && "git is not installed" }, () => {
  const root = tree();
  spawnSync("git", ["init", "-q"], { cwd: root, windowsHide: true });
  const diff = PATHS.filter((p) => (spawnSync("git", ["check-ignore", "-q", "--no-index", "--", p], { cwd: root, windowsHide: true }).status === 0) !== ignoredByRules(root, p));
  assert.deepEqual(diff, []);
});

test("without a repository the rules decide; the development key and the CA key are ignored, .infra/custom/ is not", () => {
  const root = tree();
  for (const p of [".infra/identity/dev/signing-key.pem", ".infra/ca/local/ca.key", "keys/k1.private.pem", "svc/.env"]) assert.equal(ignoredByGit(root, p), true, p);
  for (const p of [".infra/custom/host/up.sh", ".infra/dispatch/redis.compose.yml", "keys/k1.public.pem", "other/.env", "src/main.ts"]) assert.equal(ignoredByGit(root, p), false, p);
});

test("pso security:check: the development key of level 0 is not SEC001, and SEC005 is information in development but high in production", { timeout: 120_000 }, async () => {
  const base = tmp("pso-sec-level0-");
  assert.equal((await pso(base, "create", "workspace", "loja")).code, 0);
  const root = join(base, "loja");
  assert.equal((await pso(root, "create", "orchestrator", "gateway", "--runtime", "pso")).code, 0);
  assert.equal((await pso(root, "dev:token")).code, 0); // creates .infra/identity/dev/signing-key.pem, as the first pso dev does
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^PSO_/.test(k)) delete process.env[k];
  try {
    const dev = await pso(root, "security:check", "--json");
    const findings = (JSON.parse(dev.out) as { findings: Array<{ id: string; severity: string; message: string }> }).findings;
    assert.ok(!findings.some((f) => f.id === "SEC001"), JSON.stringify(findings));
    const sec005 = findings.find((f) => f.id === "SEC005");
    assert.equal(sec005?.severity, "info"); assert.match(sec005!.message, /pso dev.*provides the development identity/);
    const prod = await pso(root, "security:check", "--env", "production", "--json");
    assert.equal((JSON.parse(prod.out) as { findings: Array<{ id: string; severity: string }> }).findings.find((f) => f.id === "SEC005")?.severity, "high");
  } finally { process.env = saved; }
});
