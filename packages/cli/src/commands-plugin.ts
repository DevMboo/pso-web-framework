import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { NAME_PATTERNS, findWorkspaceRoot, isInside, loadWorkspace, walkFiles, type WorkspaceConfig } from "@pso/core";
import { CliError, writeFiles } from "./fsx.ts";
import { str } from "./args.ts";
import { camel, pascal, render, type Vars } from "./templates.ts";
import { emit, reportWrites, requireWorkspace, resolveProject, saveWorkspace, type Command, type Ctx } from "./commands.ts";
import { CLI_VERSION } from "./portal/content.ts";
import {
  PLUGIN_MANIFEST, collisions, contributedCommands, examinePlugin, insidePlugin, loadPlugins, lockEntries, resolvePluginSource,
  type CommandDecl, type GeneratorDecl, type LoadedPlugin, type PluginLock,
} from "./plugins.ts";

/**
 * `pso plugin:*` and the commands plugins contribute. See plugins.ts for the model: manifests are data, templates are rendered by
 * PSO's template engine, rules are evaluated by `pso validate`, and the code of a plugin command runs only when that command is invoked,
 * in a child process with an explicit interface.
 */

type Locks = PluginLock[];
const locksOf = (config: WorkspaceConfig): Locks => ((config as unknown as { plugins?: Locks }).plugins ?? []);
const setLocks = (config: WorkspaceConfig, locks: Locks): void => {
  const c = config as unknown as { plugins?: Locks };
  if (locks.length) c.plugins = [...locks].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  else delete c.plugins;
};

const fail = (p: LoadedPlugin, what: string): never => {
  throw new CliError(`${what} refused:\n${p.problems.map((d) => `  ${d.code}: ${d.message}`).join("\n")}`, p.problems.find((d) => d.hint)?.hint ?? "Fix the plugin, then retry");
};

function describe(p: LoadedPlugin): string[] {
  const m = p.manifest;
  if (!m) return [];
  return [
    ...(m.generators ?? []).map((g) => `  generator  ${`make:${g.name}`.padEnd(28)} ${g.summary}`),
    ...(m.commands ?? []).map((c) => `  command    ${`${m.name}:${c.name}`.padEnd(28)} ${c.summary}`),
    ...(m.rules ?? []).map((r) => `  rule       ${`${m.name}/${r.id}`.padEnd(28)} ${r.severity}: ${r.summary ?? r.message}`),
  ];
}

/** examines a candidate (not registered yet, or about to be re-pinned) together with the other registered plugins */
function candidate(root: string, config: WorkspaceConfig, lock: PluginLock): LoadedPlugin {
  const p = examinePlugin(root, lock, false);
  if (p.manifest) { p.lock = { ...lock, name: lock.name, version: p.manifest.version, integrity: p.integrity ?? lock.integrity }; }
  const others = lockEntries(config).entries.filter((e) => e.name !== lock.name).map((e) => examinePlugin(root, e, true));
  collisions([...others, p]);
  p.ok = p.problems.length === 0;
  return p;
}

export const PLUGIN_COMMANDS: Record<string, Command> = {
  "plugin:add": {
    usage: "pso plugin:add <folder|package> [--dry-run] [--json]",
    summary: "Register a declarative plugin (a folder of the workspace or an npm package installed in it): validate its pso-plugin.json, refuse collisions with built-in commands, and pin its version and integrity hash in pso.workspace.json. Nothing of the plugin is executed and nothing is downloaded",
    run(ctx) {
      const { root, config } = requireWorkspace(ctx);
      const source = ctx.positionals[0];
      if (!source) throw new CliError("Missing the plugin folder or package name", "Example: pso plugin:add ./plugins/audit, or pso plugin:add pso-plugin-audit after npm install");
      const folder = resolvePluginSource(root, ctx.cwd, source);
      if (!folder) throw new CliError(`"${source}" is neither a folder nor an npm package name`);
      const rel = relative(root, folder).split("\\").join("/");
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new CliError(`The plugin folder must be inside the workspace: ${folder}`, "Copy the plugin into the workspace (for example plugins/<name>) or install it with npm in the workspace");
      let manifestName: string | undefined;
      try { manifestName = (JSON.parse(readFileSync(join(folder, PLUGIN_MANIFEST), "utf8").replace(/^\uFEFF/, "")) as { name?: unknown }).name as string | undefined; } catch { /* reported below */ }
      const last = rel.split("/").pop() ?? "";
      const name = typeof manifestName === "string" && NAME_PATTERNS.kebab.test(manifestName) ? manifestName : NAME_PATTERNS.kebab.test(last) ? last : "unnamed";
      if (locksOf(config).some((l) => l.name === name)) throw new CliError(`Plugin "${name}" is already registered`, `Use \`pso plugin:update ${name}\` to accept a new version`);
      const p = candidate(root, config, { name, path: rel, version: "0.0.0", integrity: "" });
      if (!p.ok || !p.manifest || !p.integrity) fail(p, `Registering "${source}"`);
      const lock: PluginLock = { name: p.manifest!.name, path: rel, version: p.manifest!.version, integrity: p.integrity! };
      const dry = ctx.flags["dry-run"] === true;
      if (!dry) { setLocks(config, [...locksOf(config), lock]); saveWorkspace(root, config); }
      emit(ctx, { dryRun: dry, registered: lock, contributes: contributedCommands(p.manifest!).map((c) => c.command), rules: (p.manifest!.rules ?? []).map((r) => `${lock.name}/${r.id}`) },
        [`${dry ? "[dry-run] " : ""}registered ${lock.name} ${lock.version} (${lock.path}, ${lock.integrity.slice(0, 19)}...)`, ...describe(p)].join("\n"));
      return 0;
    },
  },
  "plugin:update": {
    usage: "pso plugin:update <name> [--dry-run] [--json]",
    summary: "Accept the current files of a registered plugin after reviewing them: validate it again and record its new version and integrity hash",
    run(ctx) {
      const { root, config } = requireWorkspace(ctx);
      const name = ctx.positionals[0];
      const old = locksOf(config).find((l) => l.name === name);
      if (!name || !old) throw new CliError(`Plugin "${name ?? ""}" is not registered`, "Run `pso plugin:list` to see the registered plugins");
      const p = candidate(root, config, old);
      if (!p.ok || !p.manifest || !p.integrity) fail(p, `Updating "${name}"`);
      const lock: PluginLock = { ...old, version: p.manifest!.version, integrity: p.integrity! };
      const changed = lock.version !== old.version || lock.integrity !== old.integrity;
      const dry = ctx.flags["dry-run"] === true;
      if (!dry && changed) { setLocks(config, locksOf(config).map((l) => (l.name === name ? lock : l))); saveWorkspace(root, config); }
      emit(ctx, { dryRun: dry, changed, from: { version: old.version, integrity: old.integrity }, to: { version: lock.version, integrity: lock.integrity } },
        changed ? `${dry ? "[dry-run] " : ""}updated ${name}: ${old.version} -> ${lock.version} (${old.integrity.slice(0, 19)}... -> ${lock.integrity.slice(0, 19)}...)` : `${name} ${lock.version}: unchanged`);
      return 0;
    },
  },
  "plugin:remove": {
    usage: "pso plugin:remove <name> [--dry-run] [--json]",
    summary: "Unregister a plugin: its generators, rules and commands stop being available. The plugin's files are left in place",
    run(ctx) {
      const { root, config } = requireWorkspace(ctx);
      const name = ctx.positionals[0];
      if (!name || !locksOf(config).some((l) => l.name === name)) throw new CliError(`Plugin "${name ?? ""}" is not registered`, "Run `pso plugin:list` to see the registered plugins");
      const dry = ctx.flags["dry-run"] === true;
      if (!dry) { setLocks(config, locksOf(config).filter((l) => l.name !== name)); saveWorkspace(root, config); }
      emit(ctx, { dryRun: dry, removed: name }, `${dry ? "[dry-run] " : ""}removed ${name} (its files were not deleted)`);
      return 0;
    },
  },
  "plugin:list": {
    usage: "pso plugin:list [--json]",
    summary: "List the registered plugins, what each contributes, and whether its files still match the pinned integrity (exit 1 when a plugin has a problem)",
    run(ctx) {
      const { root, config } = requireWorkspace(ctx);
      const { plugins, diagnostics } = loadPlugins(root, config);
      const rows = plugins.map((p) => ({ name: p.lock.name, version: p.lock.version, path: p.lock.path, integrity: p.lock.integrity, ok: p.ok, contributes: p.manifest ? contributedCommands(p.manifest).map((c) => c.command) : [], rules: (p.manifest?.rules ?? []).map((r) => `${p.lock.name}/${r.id}`), problems: p.problems }));
      const lockProblems = diagnostics.filter((d) => d.code === "PSO_PLUGIN_LOCK_SHAPE");
      emit(ctx, { plugins: rows, diagnostics }, [
        ...plugins.flatMap((p) => [`${p.lock.name.padEnd(24)} ${p.lock.version.padEnd(10)} ${p.ok ? "ok     " : "PROBLEM"} ${p.lock.path}`, ...describe(p), ...p.problems.map((d) => `  ${d.code}: ${d.message}`)]),
        ...lockProblems.map((d) => `${d.code}: ${d.message}`),
        ...(plugins.length || lockProblems.length ? [] : ["(no plugins registered)"]),
      ].join("\n"));
      return diagnostics.length ? 1 : 0;
    },
  },
};

// ---------------------------------------------------------------------------------------------------------------------------------
// contributed commands

/** the registered plugin that contributes `command`, examined now (integrity included) */
function findContributor(cwd: string, command: string): { root: string; plugin: LoadedPlugin; generator?: GeneratorDecl; cmd?: CommandDecl } | undefined {
  const root = findWorkspaceRoot(cwd);
  if (!root) return undefined;
  const { config } = loadWorkspace(root);
  if (!config || locksOf(config).length === 0) return undefined;
  const { plugins } = loadPlugins(root, config);
  for (const p of plugins) {
    const m = p.manifest;
    if (!m) continue;
    const generator = command.startsWith("make:") ? m.generators?.find((g) => `make:${g.name}` === command) : undefined;
    const cmd = m.commands?.find((c) => `${m.name}:${c.name}` === command);
    if (generator || cmd) return { root, plugin: p, ...(generator ? { generator } : {}), ...(cmd ? { cmd } : {}) };
  }
  return undefined;
}

/** a Command for a plugin generator or plugin command, or undefined when no registered plugin contributes `command` */
export function pluginCommand(command: string, cwd: string): Command | undefined {
  const found = findContributor(cwd, command);
  if (!found) return undefined;
  const { plugin, generator, cmd } = found;
  const by = `(plugin ${plugin.lock.name} ${plugin.lock.version})`;
  if (generator) {
    const opts = Object.keys(generator.options ?? {}).sort().map((o) => ` [--${o} <value>]`).join("");
    return { usage: `pso make:${generator.name} <name> [--service <name>]${opts} [--dry-run] [--force] [--json]`, summary: `${generator.summary} ${by}`, args: 1, run: (ctx) => runGenerator(ctx, found.root, command) };
  }
  return { usage: cmd!.usage, summary: `${cmd!.summary} ${by}`, args: cmd!.args ?? 0, run: (ctx) => runPluginCommand(ctx, found.root, command) };
}

/** examines the contributor again right before use: a plugin whose files changed since registration is refused */
function healthy(ctx: Ctx, command: string): { plugin: LoadedPlugin; generator?: GeneratorDecl; cmd?: CommandDecl } {
  const found = findContributor(ctx.cwd, command);
  if (!found) throw new CliError(`No registered plugin contributes "${command}" any more`);
  if (!found.plugin.ok) fail(found.plugin, `\`pso ${command}\``);
  return found;
}

function runGenerator(ctx: Ctx, _root: string, command: string): number {
  const { plugin, generator } = healthy(ctx, command);
  const g = generator!;
  const name = ctx.positionals[0];
  if (!name || !NAME_PATTERNS.kebab.test(name)) throw new CliError(`${name ? `Invalid name "${name}"` : "Missing the name"}`, `Usage: pso make:${g.name} <kebab-case-name>`);
  const project = resolveProject(ctx);
  if (g.runtimes && !g.runtimes.includes(project.runtime)) throw new CliError(`make:${g.name} generates for ${g.runtimes.join(", ")} projects; "${project.name}" is ${project.runtime}`, "Pass --service <name> to choose another project");
  const vars: Vars = { name, Name: pascal(name), camelName: camel(name), project: typeof project.name === "string" && !project.name.includes("/") && !project.name.includes("\\") ? project.name : "project", runtime: project.runtime };
  for (const [o, d] of Object.entries(g.options ?? {})) {
    const v = str(ctx.flags[o]) ?? d.default;
    if (v === undefined) { if (d.required) throw new CliError(`--${o} is required: ${d.description}`); continue; }
    const pattern = new RegExp(d.pattern ?? "^[A-Za-z0-9._-]+$");
    if (!pattern.test(v) || v.split(/[\\/]/).includes("..")) throw new CliError(`Invalid --${o} "${v}"`, `${d.description} (must match ${pattern.source})`);
    vars[camel(o)] = v;
  }
  const tplRoot = insidePlugin(plugin.root, g.template, "dir");
  if (!tplRoot) throw new CliError(`The template folder "${g.template}" is not inside the plugin`);
  const target = render(g.target, vars);
  const files: Record<string, string> = {};
  for (const abs of walkFiles(tplRoot, { ignore: new Set(["node_modules", ".git"]) }).files) {
    if (!isInside(plugin.root, abs)) throw new CliError(`Template file outside the plugin refused: ${abs}`);
    const rel = relative(tplRoot, abs).split("\\").join("/").replace(/__(\w+)__/g, (_m, k: string) => String(vars[k] ?? `__${k}__`));
    const out = `${target.replace(/\/+$/, "")}/${rel}`;
    if (isAbsolute(out) || out.split("/").some((s) => s === ".." || s === "")) throw new CliError(`Refusing to write "${out}": generated paths stay inside the project`);
    files[out] = render(readFileSync(abs, "utf8"), vars);
  }
  return reportWrites(ctx, writeFiles(project.root, files, { dryRun: ctx.flags["dry-run"] === true, force: ctx.flags["force"] === true }));
}

/** environment variables a plugin command receives from the caller's environment (besides the ones its manifest declares) */
export const PLUGIN_ENV_ALLOW = ["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "SystemDrive", "WINDIR", "ComSpec", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LANG", "LC_ALL", "TERM", "NO_COLOR", "FORCE_COLOR", "CI"] as const;

async function runPluginCommand(ctx: Ctx, root: string, command: string): Promise<number> {
  const { plugin, cmd } = healthy(ctx, command);
  const c = cmd!;
  const entry = insidePlugin(plugin.root, c.entry, "file");
  if (!entry) throw new CliError(`The entry "${c.entry}" is not inside the plugin`);
  const argv: string[] = [...ctx.positionals];
  for (const [k, v] of Object.entries(ctx.flags)) { if (v === true) argv.push(`--${k}`); else if (typeof v === "string") argv.push(`--${k}`, v); }
  const env: Record<string, string> = {};
  for (const k of [...PLUGIN_ENV_ALLOW, ...(c.env ?? [])]) { const v = process.env[k]; if (v !== undefined) env[k] = v; }
  Object.assign(env, {
    PSO_PLUGIN_NAME: plugin.lock.name, PSO_PLUGIN_VERSION: plugin.lock.version, PSO_PLUGIN_ROOT: plugin.root, PSO_PLUGIN_COMMAND: command,
    PSO_PLUGIN_ARGS: JSON.stringify({ positionals: ctx.positionals, flags: ctx.flags }), PSO_WORKSPACE_ROOT: root, PSO_CLI_VERSION: CLI_VERSION,
  });
  // no shell; the same Node.js that runs PSO; the caller's working directory; stdin, stdout and stderr are the caller's
  const child = spawn(process.execPath, [entry, ...argv], { cwd: ctx.cwd, env, stdio: "inherit", shell: false, windowsHide: true });
  return await new Promise<number>((done) => {
    child.on("error", (e) => { ctx.print(`error: ${e.message}`); done(1); });
    child.on("close", (code, signal) => done(code ?? (signal ? 1 : 0)));
  });
}
