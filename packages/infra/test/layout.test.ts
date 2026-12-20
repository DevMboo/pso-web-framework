import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { INFRA_IGNORE_FILE, ROOT_IGNORE_BLOCK, adoptLegacyWork, applyConsolidation, ensureWorkDir, ignoreRulesStatus, planConsolidation, workPath, writeIgnoreRules } from "../src/index.ts";

/**
 * One infrastructure folder (0.3.1): the allow-list ignore rules, and the consolidation of a pre-0.3.1 workspace that has a root infra/
 * folder beside .infra/. The ignore rules are checked with real Git, not by reading the patterns back.
 */
const ws = (): string => mkdtempSync(join(tmpdir(), "pso-layout-"));
const put = (root: string, rel: string, text = "x\n"): void => { const f = join(root, ...rel.split("/")); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };
const read = (root: string, rel: string): string => readFileSync(join(root, ...rel.split("/")), "utf8");
const OLD = "node_modules\n# PSO infrastructure (.infra/): key material, secrets, state and generated configuration are never committed\n.infra/\n.env\n";
const git = (root: string, ...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
const hasGit = git(tmpdir(), "--version").status === 0;
/** what `git add -A` would stage under .infra/ */
function staged(root: string): string[] {
  if (!existsSync(join(root, ".git"))) git(root, "init", "-q");
  git(root, "add", "-A");
  const out = git(root, "diff", "--cached", "--name-only").stdout.split(/\r?\n/).filter((l) => l.startsWith(".infra/")).sort();
  git(root, "reset", "-q");
  return out;
}
const GENERATED = [".infra/ca/local/ca.key", ".infra/certs/local/edge/tls.key", ".infra/secrets/local/db-catalog", ".infra/identity/local/signing-key.pem", ".infra/state.json", ".infra/sites/local/fei-shop/fei/1.0.0/index.html", ".infra/deploy/local/current.json", ".infra/backups/tx/a.conf", ".infra/a-folder-of-a-later-version/x"];

test("ignore rules: a pre-0.3.1 .gitignore loses only PSO's whole-folder rule, gains the allow-list, keeps its line endings, and a second run changes nothing", () => {
  const root = ws();
  writeFileSync(join(root, ".gitignore"), OLD.replace(/\n/g, "\r\n"));
  mkdirSync(join(root, ".infra"));
  writeFileSync(join(root, ".infra", ".gitignore"), "*\n");
  const before = ignoreRulesStatus(root);
  assert.equal(before.ok, false);
  assert.equal(before.wholeFolder, true);
  assert.deepEqual(writeIgnoreRules(root).sort(), [".gitignore", ".infra/.gitignore"]);
  const gi = read(root, ".gitignore");
  assert.ok(!/^\.infra\/\r?$/m.test(gi), "the whole-folder rule is gone");
  assert.ok(!gi.includes("generated configuration are never committed\r\n.infra/"), "and its old comment");
  for (const l of ["node_modules", ".env", ...ROOT_IGNORE_BLOCK]) assert.ok(gi.split("\r\n").includes(l), `kept or added: ${l}`);
  assert.ok(!/[^\r]\n/.test(gi), "CRLF file stays CRLF");
  assert.equal(read(root, ".infra/.gitignore"), INFRA_IGNORE_FILE);
  assert.equal(ignoreRulesStatus(root).ok, true);
  assert.deepEqual(writeIgnoreRules(root), [], "idempotent");
});

test("ignore rules: `.infra/*` (the allow-list's own line) is not mistaken for the whole-folder rule", () => {
  const root = ws();
  writeIgnoreRules(root);
  const st = ignoreRulesStatus(root);
  assert.equal(st.wholeFolder, false);
  assert.equal(st.ok, true);
  for (const rule of [".infra", "/.infra", ".infra/", "/.infra/", ".infra/**"]) {
    writeFileSync(join(root, ".gitignore"), `${rule}\n`);
    assert.equal(ignoreRulesStatus(root).wholeFolder, true, rule);
  }
});

test("ignore rules with real Git: generated, key and secret files are never staged, custom/ and dispatch/ are, even when one of the two ignore files is deleted", { skip: !hasGit && "git is not installed" }, () => {
  const root = ws();
  writeIgnoreRules(root);
  for (const f of GENERATED) put(root, f);
  put(root, ".infra/custom/production/host/up.sh");
  put(root, ".infra/dispatch/redis.compose.yml");
  const want = [".infra/.gitignore", ".infra/custom/production/host/up.sh", ".infra/dispatch/redis.compose.yml"];
  assert.deepEqual(staged(root), want);
  const inner = read(root, ".infra/.gitignore");
  writeFileSync(join(root, ".infra", ".gitignore"), ""); // emptied: the workspace .gitignore still protects
  assert.deepEqual(staged(root), want);
  writeFileSync(join(root, ".infra", ".gitignore"), inner);
  writeFileSync(join(root, ".gitignore"), ""); // emptied: .infra/.gitignore still protects
  assert.deepEqual(staged(root), want);
});

test("consolidation: PSO's broker file moves, an identical duplicate is removed, a different one is a conflict, the workspace's own files move only with --include-custom", () => {
  const root = ws();
  writeFileSync(join(root, ".gitignore"), OLD);
  put(root, "infra/dispatch/redis.compose.yml", "# docker compose -f infra/dispatch/redis.compose.yml up -d\n");
  put(root, "infra/dispatch/kafka.compose.yml", "same\n"); put(root, ".infra/dispatch/kafka.compose.yml", "same\n");
  put(root, "infra/dispatch/rabbitmq.compose.yml", "mine\n"); put(root, ".infra/dispatch/rabbitmq.compose.yml", "theirs\n");
  put(root, "infra/production/host/compose.sh", "exec docker compose -f .infra/docker/production/compose.yml -f infra/production/compose.override.yml\n");
  put(root, "infra/production/compose.override.yml", "x: 1\n");
  mkdirSync(join(root, "tls"));
  const p = planConsolidation(root);
  const by = (k: string) => p.steps.filter((s) => s.kind === k).map((s) => `${s.from}${s.to ? `>${s.to}` : ""}:${s.applies}`);
  assert.deepEqual(by("move"), ["infra/dispatch/redis.compose.yml>.infra/dispatch/redis.compose.yml:true"]);
  assert.deepEqual(by("duplicate"), ["infra/dispatch/kafka.compose.yml>.infra/dispatch/kafka.compose.yml:true"]);
  assert.deepEqual(by("conflict"), ["infra/dispatch/rabbitmq.compose.yml>.infra/dispatch/rabbitmq.compose.yml:false"]);
  assert.deepEqual(by("custom"), ["infra/production>.infra/custom/production:false"], "the workspace's own files are reported, not moved");
  assert.deepEqual(by("legacy"), ["tls/:false"], "0.1 folders are reported and left in place");
  assert.ok(p.steps.some((s) => s.kind === "ignore-rules" && s.applies));
  const r = applyConsolidation(root, p);
  assert.ok(existsSync(join(root, ".infra/dispatch/redis.compose.yml")));
  assert.ok(!existsSync(join(root, "infra/dispatch/redis.compose.yml")) && !existsSync(join(root, "infra/dispatch/kafka.compose.yml")));
  assert.equal(read(root, "infra/dispatch/rabbitmq.compose.yml"), "mine\n", "a conflict keeps both copies");
  assert.equal(read(root, ".infra/dispatch/rabbitmq.compose.yml"), "theirs\n");
  assert.ok(existsSync(join(root, "infra/production/host/compose.sh")), "own files stay without --include-custom");
  assert.ok(existsSync(join(root, "tls")));
  assert.ok(r.wrote.includes(".gitignore") && r.wrote.includes(".infra/custom/README.md"));
});

test("consolidation with --include-custom --rewrite-references: one folder, references updated with backups, database migrations and foreign paths untouched, and a second run has nothing to do", () => {
  const root = ws();
  writeFileSync(join(root, ".gitignore"), OLD);
  put(root, "infra/production/host/compose.sh", "cd /opt/app\nexec docker compose -f .infra/docker/production/compose.yml -f infra/production/compose.override.yml\n");
  put(root, "infra/production/compose.override.yml", "# used with infra/production/host/compose.sh\n");
  put(root, "infra/dispatch/redis.compose.yml", "# docker compose -f infra/dispatch/redis.compose.yml up -d\n");
  const doc = [
    "Run `infra/production/host/compose.sh` (see infra/production/).",
    "Relative: ./infra/production/host/compose.sh",
    "Not ours: /srv/infra/production/x, my-infra/production, .infra/docker/production/compose.yml, $ROOT/infra/production",
    "",
  ].join("\n");
  put(root, "docs/PRODUCTION.md", doc);
  const migration = "-- the agent (infra/production/host/compose.sh) reports\nCREATE TABLE t (id int);\n";
  put(root, "services/identity/src/main/resources/db/migration/V8__watch.sql", migration);
  put(root, "node_modules/x/README.md", "infra/production/host/compose.sh\n");
  const p = planConsolidation(root, { includeCustom: true });
  const files = [...new Set(p.references.map((h) => h.file))].sort();
  assert.deepEqual(files, ["docs/PRODUCTION.md", "infra/dispatch/redis.compose.yml", "infra/production/compose.override.yml", "infra/production/host/compose.sh", "services/identity/src/main/resources/db/migration/V8__watch.sql"], "node_modules is not scanned");
  assert.ok(p.references.find((h) => h.file.endsWith("V8__watch.sql"))!.frozen, "a database migration is marked frozen");
  const r = applyConsolidation(root, p, { rewriteReferences: true, tx: "t1" });
  assert.ok(!existsSync(join(root, "infra")), "the root infra/ folder is gone");
  assert.equal(read(root, ".infra/custom/production/host/compose.sh"), "cd /opt/app\nexec docker compose -f .infra/docker/production/compose.yml -f .infra/custom/production/compose.override.yml\n", "a moved file is rewritten at its new place");
  assert.equal(read(root, ".infra/dispatch/redis.compose.yml"), "# docker compose -f .infra/dispatch/redis.compose.yml up -d\n");
  assert.equal(read(root, "docs/PRODUCTION.md"), [
    "Run `.infra/custom/production/host/compose.sh` (see .infra/custom/production/).",
    "Relative: ./.infra/custom/production/host/compose.sh",
    "Not ours: /srv/infra/production/x, my-infra/production, .infra/docker/production/compose.yml, $ROOT/infra/production",
    "",
  ].join("\n"));
  assert.equal(read(root, "services/identity/src/main/resources/db/migration/V8__watch.sql"), migration, "a migration is never rewritten");
  assert.deepEqual(r.pending.map((h) => h.file), ["services/identity/src/main/resources/db/migration/V8__watch.sql"]);
  assert.equal(read(root, ".infra/backups/t1/docs/PRODUCTION.md"), doc, "every rewritten file has a backup");
  assert.equal(read(root, "node_modules/x/README.md"), "infra/production/host/compose.sh\n");
  const again = planConsolidation(root, { includeCustom: true });
  assert.deepEqual(again.steps, [], JSON.stringify(again.steps));
});

test("work state: a pre-0.3.1 root .pso/ is adopted into .infra/work/ on first use, keeping its files; writers get a README and the .infra/ ignore rules", () => {
  const root = ws();
  put(root, ".pso/registry.json", "{\"services\":[]}\n"); put(root, ".pso/testing/runs/20261201000000-0123abcd.json", "{}\n"); put(root, ".pso/logs/users.log", "line\n");
  assert.equal(workPath(root, "logs"), join(root, ".infra", "work", "logs"));
  assert.ok(!existsSync(join(root, ".pso")), "the old folder is gone");
  assert.equal(read(root, ".infra/work/registry.json"), "{\"services\":[]}\n");
  assert.equal(read(root, ".infra/work/testing/runs/20261201000000-0123abcd.json"), "{}\n");
  assert.match(read(root, ".infra/work/README.md"), /newest 50/);
  assert.equal(read(root, ".infra/.gitignore"), INFRA_IGNORE_FILE);
  assert.equal(adoptLegacyWork(root), false, "nothing left to adopt");

  // a fresh workspace: readers create nothing, writers create the folder with its README
  const fresh = ws();
  workPath(fresh, "testing", "runs");
  assert.ok(!existsSync(join(fresh, ".infra")), "reading does not write");
  assert.equal(ensureWorkDir(fresh, "artifacts"), join(fresh, ".infra", "work", "artifacts"));
  assert.ok(existsSync(join(fresh, ".infra", "work", "README.md")));
  assert.equal(read(fresh, ".infra/.gitignore"), INFRA_IGNORE_FILE);
});

test("work state: a root .pso/ holding anything the CLI did not write there is never renamed; consolidation moves the CLI's entries and reports the rest", () => {
  const root = ws();
  put(root, ".pso/logs/users.log", "line\n"); put(root, ".pso/generated/app.ts", "export {};\n");
  assert.equal(adoptLegacyWork(root), false);
  assert.ok(existsSync(join(root, ".pso", "logs", "users.log")));
  const plan = planConsolidation(root, {});
  const logs = plan.steps.find((s) => s.from === ".pso/logs");
  assert.equal(logs?.kind, "move"); assert.equal(logs?.to, ".infra/work/logs");
  assert.equal(plan.steps.find((s) => s.from === ".pso/generated")?.kind, "legacy");
  applyConsolidation(root, plan, {});
  assert.equal(read(root, ".infra/work/logs/users.log"), "line\n");
  assert.match(read(root, ".infra/work/README.md"), /newest 50/, "the moved work state gets its README");
  assert.equal(read(root, ".pso/generated/app.ts"), "export {};\n", "a project's own .pso/ entry is left where it is");
  assert.ok(!planConsolidation(root, {}).steps.some((s) => s.applies), "a second run has nothing to do");
});

test("work state with real Git: nothing under .infra/work/ is ever staged", { skip: !hasGit && "git is not installed" }, () => {
  const root = ws();
  writeFileSync(join(root, ".gitignore"), `node_modules\n${ROOT_IGNORE_BLOCK.join("\n")}\n`);
  ensureWorkDir(root, "logs"); put(root, ".infra/work/logs/users.log", "secret-ish line\n"); put(root, ".infra/work/registry.json", "{}\n");
  assert.deepEqual(staged(root), [".infra/.gitignore"]);
});
