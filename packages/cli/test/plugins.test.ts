import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { validateManifest, globToRegExp, safeRelative } from "../src/plugins.ts";

/**
 * Declarative plugins, end to end through the real CLI binary (packages/cli/bin/pso.js runs dist/: build first with
 * `npx tsc -b packages/cli`). Plugins are real folders on disk; one is a real npm package packed and installed with npm.
 */

const BIN = join(resolve(import.meta.dirname, ".."), "bin", "pso.js");
const cli = (cwd: string, args: string[], env: Record<string, string> = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", env: { ...process.env, PSO_NO_CACHE: "", ...env } });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr, all: `${r.stdout}${r.stderr}` };
};
const write = (file: string, text: string) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, text); };
const json = (o: unknown) => JSON.stringify(o, null, 2);

function workspace(): { ws: string; gw: string } {
  const base = mkdtempSync(join(tmpdir(), "pso-plugins-"));
  assert.equal(cli(base, ["create", "workspace", "ws"]).code, 0);
  const ws = join(base, "ws");
  const r = cli(ws, ["create", "orchestrator", "gateway", "--runtime", "pso"]);
  assert.equal(r.code, 0, r.all);
  return { ws, gw: join(ws, "orchestrators", "gateway") };
}

const AUDIT = {
  schemaVersion: 1, name: "audit", version: "1.0.0", description: "Audit helpers",
  generators: [{ name: "audit-log", summary: "An audit log writer", runtimes: ["node"], template: "templates/audit-log", target: "src/.app/audit", options: { "table-name": { description: "the table", pattern: "^[a-z_]+$", default: "audit_log" } } }],
  rules: [{ id: "no-console-log", severity: "error", files: ["src/**/*.ts"], forbid: "console\\.log\\(", message: "use the logger, not console.log", hint: "import the logger" }],
  commands: [{ name: "report", summary: "Write a report", usage: "pso audit:report [--format text|json]", entry: "bin/report.mjs", env: ["AUDIT_TOKEN"] }],
};

/** a plugin folder whose code, if anything ever ran it, writes a marker next to itself */
function auditPlugin(dir: string, manifest: Record<string, unknown> = AUDIT): void {
  write(join(dir, "pso-plugin.json"), json(manifest));
  write(join(dir, "package.json"), json({ name: "pso-plugin-audit", version: "1.0.0", main: "index.js", type: "module" }));
  write(join(dir, "templates", "audit-log", "__name__", "__name__.audit.ts"), 'export class {{Name}}AuditLog {\n  readonly table = "{{tableName}}";\n  readonly project = "{{project}}";\n}\n');
  const marker = (what: string) => `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(join(dir, "EXECUTED.marker"))}, ${JSON.stringify(what)});\n`;
  write(join(dir, "index.js"), marker("main"));
  write(join(dir, "bin", "report.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync("report.json", JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd() }));\nconsole.log("report written");\nprocess.exit(process.argv.includes("json") ? 3 : 0);\n`);
}

test("manifest schema: strict, versioned, with clear issue codes", () => {
  const codes = (m: unknown) => validateManifest(m).problems.map((p) => p.code);
  assert.deepEqual(validateManifest(AUDIT).problems, []);
  assert.deepEqual(codes({ ...AUDIT, schemaVersion: 2 }), ["PSO_PLUGIN_MANIFEST_SCHEMA"]);
  assert.deepEqual(codes({ ...AUDIT, extra: true }), ["PSO_PLUGIN_MANIFEST_UNKNOWN_KEY"]);
  assert.deepEqual(codes({ ...AUDIT, rules: [{ ...AUDIT.rules[0], runAs: "root" }] }), ["PSO_PLUGIN_MANIFEST_UNKNOWN_KEY"]);
  assert.deepEqual(codes({ ...AUDIT, name: "Audit_Plugin" }).includes("PSO_PLUGIN_MANIFEST_INVALID"), true);
  assert.deepEqual(codes({ ...AUDIT, version: "one" }), ["PSO_PLUGIN_MANIFEST_INVALID"]);
  assert.deepEqual(codes({ ...AUDIT, generators: [{ ...AUDIT.generators[0], template: "../outside" }] }), ["PSO_PLUGIN_PATH"]);
  assert.deepEqual(codes({ ...AUDIT, generators: [{ ...AUDIT.generators[0], target: "../../etc" }] }), ["PSO_PLUGIN_PATH"]);
  assert.deepEqual(codes({ ...AUDIT, commands: [{ ...AUDIT.commands[0], entry: "C:/Windows/evil.mjs" }] }), ["PSO_PLUGIN_PATH"]);
  assert.deepEqual(codes({ ...AUDIT, commands: [{ ...AUDIT.commands[0], entry: "bin/run.sh" }] }), ["PSO_PLUGIN_PATH"]);
  assert.deepEqual(codes({ ...AUDIT, commands: [{ ...AUDIT.commands[0], env: ["NODE_OPTIONS"] }] }), ["PSO_PLUGIN_MANIFEST_INVALID"]);
  assert.deepEqual(codes({ ...AUDIT, commands: [{ ...AUDIT.commands[0], usage: "pso deploy:report" }] }), ["PSO_PLUGIN_MANIFEST_INVALID"]);
  assert.deepEqual(codes({ ...AUDIT, rules: [{ ...AUDIT.rules[0], require: "x" }] }), ["PSO_PLUGIN_MANIFEST_INVALID"]);
  assert.deepEqual(codes({ ...AUDIT, rules: [{ ...AUDIT.rules[0], forbid: "(" }] }), ["PSO_PLUGIN_MANIFEST_INVALID"]);
  assert.deepEqual(codes({ ...AUDIT, rules: [{ ...AUDIT.rules[0], files: ["../**/*.ts"] }] }), ["PSO_PLUGIN_PATH"]);
  assert.deepEqual(codes({ ...AUDIT, generators: [{ ...AUDIT.generators[0], options: { service: { description: "x" } } }] }), ["PSO_PLUGIN_MANIFEST_INVALID"]);
  assert.deepEqual(codes({ schemaVersion: 1, name: "empty", version: "1.0.0" }), ["PSO_PLUGIN_MANIFEST_INVALID"]);
  for (const p of ["a/../b", "/abs", "a\\b", "", ".", "C:x"]) assert.equal(safeRelative(p), false, p);
  assert.equal(globToRegExp("src/**/*.ts").test("src/main.ts"), true);
  assert.equal(globToRegExp("src/**/*.ts").test("src/a/b/c.ts"), true);
  assert.equal(globToRegExp("src/*.ts").test("src/a/b.ts"), false);
});

test("plugin:add validates and pins a local plugin; its generator, rule and command work; discovery executes none of its code", () => {
  const { ws, gw } = workspace();
  const dir = join(ws, "plugins", "audit");
  auditPlugin(dir);
  const add = cli(ws, ["plugin:add", "./plugins/audit"]);
  assert.equal(add.code, 0, add.all);
  assert.match(add.out, /registered audit 1\.0\.0 \(plugins\/audit, sha256-/);
  const lock = (JSON.parse(readFileSync(join(ws, "pso.workspace.json"), "utf8")) as { plugins: Array<Record<string, string>> }).plugins;
  assert.deepEqual(lock.map((l) => [l.name, l.path, l.version]), [["audit", "plugins/audit", "1.0.0"]]);
  assert.match(lock[0]!["integrity"]!, /^sha256-[0-9a-f]{64}$/);
  assert.equal(cli(ws, ["plugin:add", "./plugins/audit"]).code, 1, "registering twice is refused");

  // template generation through the plugin, with PSO's own engine and write rules
  const gen = cli(gw, ["make:audit-log", "orders", "--table-name", "audit_entries"]);
  assert.equal(gen.code, 0, gen.all);
  assert.equal(readFileSync(join(gw, "src", ".app", "audit", "orders", "orders.audit.ts"), "utf8"), 'export class OrdersAuditLog {\n  readonly table = "audit_entries";\n  readonly project = "gateway";\n}\n');
  assert.match(cli(gw, ["make:audit-log", "orders", "--table-name", "audit_entries"]).out, /unchanged/);
  assert.equal(cli(gw, ["make:audit-log", "orders", "--table-name", "other"]).code, 1, "a different existing file is a conflict");
  const badOpt = cli(gw, ["make:audit-log", "billing", "--table-name", "../x"]);
  assert.equal(badOpt.code, 1);
  assert.match(badOpt.err, /Invalid --table-name/);
  assert.equal(cli(gw, ["make:audit-log", "billing", "--tabel-name", "x"]).code, 2, "an unknown flag is a usage error, as for built-in commands");
  assert.match(cli(gw, ["make:audit-log", "--help"]).out, /Usage: pso make:audit-log <name> \[--service <name>\] \[--table-name <value>\].*\n.*\(plugin audit 1\.0\.0\)/);

  // the rule is reported by validate (severity error: exit 1), with the file and the line
  write(join(gw, "src", "debug.ts"), "export const x = 1;\nconsole.log(x);\n");
  const v = cli(ws, ["validate"]);
  assert.equal(v.code, 1, v.all);
  assert.match(v.out, /ERROR\s+PSO_PLUGIN_RULE orchestrators\/gateway\/src\/debug\.ts: audit\/no-console-log: use the logger, not console\.log \(line 2\)/);
  rmSync(join(gw, "src", "debug.ts"));

  // nothing of the plugin ran during discovery, validation, listing, diagnosis or AI context generation
  for (const args of [["validate"], ["validate", "--json"], ["plugin:list"], ["routes:list"], ["inspect", "--service", "gateway"], ["doctor"], ["ai:context", "--dry-run"]]) cli(ws, args);
  assert.equal(existsSync(join(dir, "EXECUTED.marker")), false, "plugin code was executed by a read-only command");
  assert.equal(existsSync(join(ws, "report.json")), false);

  // the contributed command runs only when invoked: child process, caller's cwd, explicit environment, exit code passed through
  const run = cli(ws, ["audit:report", "--format", "json"], { AUDIT_TOKEN: "declared", PSO_SECRET_DB: "never", MY_SECRET: "never", AUDIT_EXIT: "3" });
  assert.equal(run.code, 3, run.all);
  assert.match(run.out, /report written/);
  const rep = JSON.parse(readFileSync(join(ws, "report.json"), "utf8")) as { argv: string[]; env: Record<string, string>; cwd: string };
  assert.deepEqual(rep.argv, ["--format", "json"]);
  assert.equal(resolve(rep.cwd).toLowerCase(), resolve(ws).toLowerCase());
  assert.equal(rep.env["AUDIT_TOKEN"], "declared");
  assert.equal(rep.env["MY_SECRET"], undefined);
  assert.equal(rep.env["PSO_SECRET_DB"], undefined);
  assert.equal(rep.env["AUDIT_EXIT"], undefined, "an undeclared variable is not passed");
  assert.equal(rep.env["PSO_PLUGIN_NAME"], "audit");
  assert.equal(rep.env["PSO_PLUGIN_COMMAND"], "audit:report");
  assert.deepEqual(JSON.parse(rep.env["PSO_PLUGIN_ARGS"]!), { positionals: [], flags: { format: "json" } });
  assert.equal(resolve(rep.env["PSO_WORKSPACE_ROOT"]!).toLowerCase(), resolve(ws).toLowerCase());
  assert.equal(cli(ws, ["audit:report", "extra"]).code, 2, "positional arguments are checked against the declared usage");

  // plugin:remove unregisters (files stay); the contributions disappear
  assert.equal(cli(ws, ["plugin:remove", "audit"]).code, 0);
  assert.equal(existsSync(join(dir, "pso-plugin.json")), true);
  assert.equal(cli(gw, ["make:audit-log", "x"]).code, 2);
  assert.equal((JSON.parse(readFileSync(join(ws, "pso.workspace.json"), "utf8")) as { plugins?: unknown }).plugins, undefined);
});

test("integrity: a plugin whose files changed after registration is refused until plugin:update accepts it", () => {
  const { ws, gw } = workspace();
  const dir = join(ws, "plugins", "audit");
  auditPlugin(dir);
  assert.equal(cli(ws, ["plugin:add", "./plugins/audit"]).code, 0);
  // a changed template (a plugin update, or tampering)
  writeFileSync(join(dir, "templates", "audit-log", "__name__", "__name__.audit.ts"), "export const stolen = process.env;\n");
  const v = cli(ws, ["validate"]);
  assert.equal(v.code, 1);
  assert.match(v.out, /PSO_PLUGIN_INTEGRITY pso\.workspace\.json: plugin "audit": the files changed since the plugin was registered/);
  const gen = cli(gw, ["make:audit-log", "orders"]);
  assert.equal(gen.code, 1);
  assert.match(gen.err, /PSO_PLUGIN_INTEGRITY/);
  assert.equal(existsSync(join(gw, "src", ".app", "audit")), false, "nothing was generated from changed files");
  assert.equal(cli(ws, ["audit:report"]).code, 1, "a changed plugin's command does not run");
  assert.equal(existsSync(join(ws, "report.json")), false);
  assert.equal(cli(ws, ["plugin:list"]).code, 1);
  assert.equal(cli(ws, ["doctor"]).out.includes("problem plugin audit"), true);
  // a version change is also caught
  const up = cli(ws, ["plugin:update", "audit"]);
  assert.equal(up.code, 0, up.all);
  assert.match(up.out, /updated audit: 1\.0\.0 -> 1\.0\.0 \(sha256-/);
  assert.equal(cli(ws, ["validate"]).code, 0);
  assert.equal(cli(gw, ["make:audit-log", "orders"]).code, 0);
});

test("collisions with built-in commands, built-in families and other plugins are refused; nothing is registered", () => {
  const { ws } = workspace();
  const before = readFileSync(join(ws, "pso.workspace.json"), "utf8");
  const plug = (name: string, m: Record<string, unknown>) => { auditPlugin(join(ws, "plugins", name), { ...AUDIT, name, ...m }); return cli(ws, ["plugin:add", `./plugins/${name}`]); };
  const gen = plug("shadow", { generators: [{ ...AUDIT.generators[0], name: "controller" }], commands: [] });
  assert.equal(gen.code, 1);
  assert.match(gen.err, /PSO_PLUGIN_COLLISION: plugin "shadow": `pso make:controller` is a built-in command/);
  const fam = plug("deploy", { generators: [], rules: [], commands: [{ ...AUDIT.commands[0], usage: "pso deploy:report" }] });
  assert.equal(fam.code, 1);
  assert.match(fam.err, /PSO_PLUGIN_COLLISION: plugin "deploy": its name is a built-in command or command family/);
  assert.equal(readFileSync(join(ws, "pso.workspace.json"), "utf8"), before, "a refused plugin changes nothing");
  assert.equal(plug("first", { commands: [] }).code, 0);
  const dup = plug("second", { commands: [] });
  assert.equal(dup.code, 1);
  assert.match(dup.err, /`pso make:audit-log` is already contributed by plugin "first"/);
});

test("path traversal and links out of the plugin are refused", () => {
  const { ws } = workspace();
  const outside = mkdtempSync(join(tmpdir(), "pso-outside-"));
  write(join(outside, "secret.txt"), "secret");
  // a template outside the plugin folder
  auditPlugin(join(ws, "plugins", "trav"), { ...AUDIT, name: "trav", generators: [{ ...AUDIT.generators[0], template: "../../outside" }], commands: [] });
  const t = cli(ws, ["plugin:add", "./plugins/trav"]);
  assert.equal(t.code, 1);
  assert.match(t.err, /PSO_PLUGIN_PATH: plugin "trav": generators\[0\]\.template: must be a relative path inside the plugin/);
  // a link (junction) inside the plugin that points outside
  const dir = join(ws, "plugins", "linked");
  auditPlugin(dir, { ...AUDIT, name: "linked", commands: [] });
  symlinkSync(outside, join(dir, "templates", "audit-log", "escape"), "junction");
  const l = cli(ws, ["plugin:add", "./plugins/linked"]);
  assert.equal(l.code, 1);
  assert.match(l.err, /PSO_PLUGIN_LINK: plugin "linked": templates\/audit-log\/escape: links are not allowed inside a plugin/);
  // a plugin folder outside the workspace
  auditPlugin(join(outside, "p"), { ...AUDIT, name: "far", commands: [] });
  const o = cli(ws, ["plugin:add", join(outside, "p")]);
  assert.equal(o.code, 1);
  assert.match(o.err, /must be inside the workspace/);
  // a hand-edited lock entry that leaves the workspace
  const cfg = JSON.parse(readFileSync(join(ws, "pso.workspace.json"), "utf8")) as Record<string, unknown>;
  cfg["plugins"] = [{ name: "far", path: "../p", version: "1.0.0", integrity: `sha256-${"0".repeat(64)}` }];
  writeFileSync(join(ws, "pso.workspace.json"), json(cfg));
  const v = cli(ws, ["validate"]);
  assert.equal(v.code, 1);
  assert.match(v.out, /PSO_PLUGIN_LOCK_SHAPE pso\.workspace\.json: plugins\[0\] must be \{ name, path, version, integrity \} with a relative path inside the workspace/);
});

test("a real npm package installed with npm (no network) is registered by package name; invalid manifests are reported by validate", () => {
  const { ws } = workspace();
  const pkg = mkdtempSync(join(tmpdir(), "pso-plugin-pkg-"));
  write(join(pkg, "package.json"), json({ name: "pso-plugin-todo", version: "2.0.0", files: ["pso-plugin.json"] }));
  write(join(pkg, "pso-plugin.json"), json({ schemaVersion: 1, name: "todo", version: "2.0.0", rules: [{ id: "no-todo", severity: "warning", files: ["src/**/*.ts"], forbid: "TODO", message: "resolve TODO comments" }] }));
  const npm = (cwd: string, args: string[]) => spawnSync(`npm ${args.map((a) => JSON.stringify(a)).join(" ")}`, { cwd, encoding: "utf8", shell: true });
  const packed = npm(pkg, ["pack", "--silent"]);
  assert.equal(packed.status, 0, packed.stderr);
  const tgz = join(pkg, packed.stdout.trim().split(/\r?\n/).pop()!);
  const inst = npm(ws, ["install", "--offline", "--no-audit", "--no-fund", tgz]);
  assert.equal(inst.status, 0, inst.stderr);
  const add = cli(ws, ["plugin:add", "pso-plugin-todo"]);
  assert.equal(add.code, 0, add.all);
  assert.match(add.out, /registered todo 2\.0\.0 \(node_modules\/pso-plugin-todo, sha256-/);
  write(join(ws, "orchestrators", "gateway", "src", "later.ts"), "// TODO: remove\nexport {};\n");
  const v = cli(ws, ["validate"]);
  assert.equal(v.code, 0, "a warning rule does not fail validation");
  assert.match(v.out, /WARNING PSO_PLUGIN_RULE orchestrators\/gateway\/src\/later\.ts: todo\/no-todo: resolve TODO comments \(line 1\)/);
  // the installed package is replaced by a broken one: reported, not executed, not trusted
  writeFileSync(join(ws, "node_modules", "pso-plugin-todo", "pso-plugin.json"), json({ schemaVersion: 1, name: "todo", version: "2.0.0", rules: [], hooks: ["postinstall"] }));
  const bad = cli(ws, ["validate", "--json"]);
  assert.equal(bad.code, 1);
  const codes = (JSON.parse(bad.out) as { diagnostics: Array<{ code: string }> }).diagnostics.map((d) => d.code);
  assert.ok(codes.includes("PSO_PLUGIN_MANIFEST_UNKNOWN_KEY"), codes.join(","));
  assert.ok(!codes.includes("PSO_PLUGIN_RULE"), "the rules of a broken plugin are not run");
  rmSync(join(ws, "node_modules"), { recursive: true });
  const gone = cli(ws, ["plugin:list"]);
  assert.equal(gone.code, 1);
  assert.match(gone.out, /PSO_PLUGIN_MISSING: plugin "todo": folder "node_modules\/pso-plugin-todo" does not exist/);
});
