import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { NAME_PATTERNS, isInside, walkFiles, type Diagnostic, type WorkspaceConfig, WORKSPACE_FILE } from "@pso/core";
import { optionsFromUsage } from "./cli-spec.ts";
import { NOT_IMPLEMENTED } from "./unimplemented.ts";

/**
 * Declarative plugins.
 *
 * A plugin is a folder (a local directory of the workspace, or an npm package installed in the workspace's node_modules) with a
 * `pso-plugin.json` manifest. It contributes, as DATA:
 *   - generators: `pso make:<generator> <name>` renders a template directory of the plugin with PSO's own template engine;
 *   - rules: checks `pso validate` runs over the files of each project (a regular expression that must or must not match);
 *   - commands: `pso <plugin>:<command>` runs a JavaScript file of the plugin in a child process, ONLY when the user invokes it.
 *
 * A plugin is registered explicitly in `pso.workspace.json` (`plugins`, written by `pso plugin:add`) with the version and an integrity
 * hash of all its files. Discovery, validation, Studio and AI context generation read the manifest and hash the files; they never
 * import, require or execute anything from a plugin (see concepts/why/why-no-code-execution-in-discovery). Nothing is fetched from the
 * network: an npm plugin is installed by the user with npm first.
 */

export const PLUGIN_MANIFEST = "pso-plugin.json";
export const PLUGIN_SCHEMA_VERSION = 1;
/** bounds on what a plugin may contain (hashing reads every file) */
export const PLUGIN_LIMITS = { files: 2000, bytes: 20 * 1024 * 1024, pattern: 300, scannedFile: 1024 * 1024 } as const;

export interface PluginLock { name: string; path: string; version: string; integrity: string }
export interface OptionDecl { description: string; pattern?: string; default?: string; required?: boolean }
export interface GeneratorDecl { name: string; summary: string; runtimes?: string[]; template: string; target: string; options?: Record<string, OptionDecl> }
export interface RuleDecl { id: string; summary?: string; severity: "error" | "warning"; projects?: Array<"services" | "frontends">; runtimes?: string[]; files: string[]; forbid?: string; require?: string; message: string; hint?: string }
export interface CommandDecl { name: string; summary: string; usage: string; args?: number; entry: string; env?: string[] }
export interface PluginManifest { schemaVersion: 1; name: string; version: string; description?: string; generators?: GeneratorDecl[]; rules?: RuleDecl[]; commands?: CommandDecl[] }

export interface LoadedPlugin {
  lock: PluginLock;
  /** canonical folder of the plugin */
  root: string;
  manifest?: PluginManifest;
  /** integrity of the files as they are now */
  integrity?: string;
  /** false when anything about the plugin is wrong: nothing it contributes is used */
  ok: boolean;
  problems: Diagnostic[];
}

const KEBAB = NAME_PATTERNS.kebab;
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const ENTRY_EXT = /\.(mjs|cjs|js)$/;
/** option names a generator may not declare: the generator command itself uses them */
const RESERVED_OPTIONS = new Set(["service", "dry-run", "force", "json", "help", "name", "no-cache"]);
/** environment variables a plugin may never ask for: PSO's own (it gets the PSO_PLUGIN_* set explicitly) and the process loader's */
const FORBIDDEN_ENV = /^(PSO_|NODE_OPTIONS$|NODE_PATH$|LD_|DYLD_)/;

const IGNORED = new Set(["node_modules", ".git"]);

let builtinNames: () => readonly string[] = () => [];
/** registry.ts calls this once with the names of the built-in commands (plugins can never take one of them, or their namespace) */
export function registerBuiltinCommands(names: () => readonly string[]): void { builtinNames = names; }

const diag = (severity: Diagnostic["severity"], code: string, message: string, hint?: string): Diagnostic => ({ code, severity, message, file: WORKSPACE_FILE, ...(hint ? { hint } : {}) });

// ---------------------------------------------------------------------------------------------------------------------------------
// manifest schema (strict: unknown keys are refused at every level)

type Push = (code: string, message: string, hint?: string) => void;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function keys(o: Record<string, unknown>, allowed: readonly string[], where: string, push: Push): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) push("PSO_PLUGIN_MANIFEST_UNKNOWN_KEY", `${where}: unknown key "${k}"`, `Allowed: ${allowed.join(", ")}`);
}

/** a path inside the plugin, written with forward slashes: relative, no "..", no drive or root, no empty segment */
export function safeRelative(p: unknown): p is string {
  if (typeof p !== "string" || p.length === 0 || p.length > 200 || p.includes("\\") || p.includes("\0") || isAbsolute(p) || /^[A-Za-z]:/.test(p) || p.startsWith("/")) return false;
  return p.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

function regexOk(p: unknown): p is string {
  if (typeof p !== "string" || p.length === 0 || p.length > PLUGIN_LIMITS.pattern) return false;
  try { new RegExp(p, "m"); return true; } catch { return false; }
}

/** Validates a parsed manifest. Returns the typed manifest only when there is no problem. */
export function validateManifest(raw: unknown): { manifest?: PluginManifest; problems: Array<{ code: string; message: string; hint?: string }> } {
  const problems: Array<{ code: string; message: string; hint?: string }> = [];
  const push: Push = (code, message, hint) => problems.push({ code, message, ...(hint ? { hint } : {}) });
  const bad = (where: string, what: string) => push("PSO_PLUGIN_MANIFEST_INVALID", `${where}: ${what}`);
  if (!isObj(raw)) { bad(PLUGIN_MANIFEST, "must be a JSON object"); return { problems }; }
  if (raw["schemaVersion"] !== PLUGIN_SCHEMA_VERSION) { push("PSO_PLUGIN_MANIFEST_SCHEMA", `unsupported schemaVersion ${JSON.stringify(raw["schemaVersion"])} (this CLI reads ${PLUGIN_SCHEMA_VERSION})`, "Use a plugin version written for this PSO version"); return { problems }; }
  keys(raw, ["schemaVersion", "name", "version", "description", "generators", "rules", "commands"], PLUGIN_MANIFEST, push);
  const name = raw["name"];
  if (typeof name !== "string" || !KEBAB.test(name) || name.length > 40) bad("name", "must be kebab-case, at most 40 characters");
  if (typeof raw["version"] !== "string" || !SEMVER.test(raw["version"])) bad("version", "must be a semantic version (1.2.3)");
  if (raw["description"] !== undefined && (typeof raw["description"] !== "string" || raw["description"].length > 300)) bad("description", "must be a string of at most 300 characters");
  const list = (k: string): Array<Record<string, unknown>> => {
    const v = raw[k];
    if (v === undefined) return [];
    if (!Array.isArray(v) || !v.every(isObj)) { bad(k, "must be an array of objects"); return []; }
    return v as Array<Record<string, unknown>>;
  };
  const strList = (v: unknown, test: (s: string) => boolean): boolean => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && test(x));
  const seen = new Set<string>();
  const unique = (kind: string, n: unknown, where: string): void => { const k = `${kind}:${String(n)}`; if (seen.has(k)) bad(where, `duplicate ${kind} "${String(n)}"`); seen.add(k); };

  list("generators").forEach((g, i) => {
    const w = `generators[${i}]`;
    keys(g, ["name", "summary", "runtimes", "template", "target", "options"], w, push);
    if (typeof g["name"] !== "string" || !KEBAB.test(g["name"])) bad(`${w}.name`, "must be kebab-case"); else unique("generator", g["name"], w);
    if (typeof g["summary"] !== "string" || !g["summary"].trim()) bad(`${w}.summary`, "is required");
    if (g["runtimes"] !== undefined && !strList(g["runtimes"], (s) => KEBAB.test(s))) bad(`${w}.runtimes`, "must be a non-empty array of runtime names (node, spring-boot, ...)");
    if (!safeRelative(g["template"])) push("PSO_PLUGIN_PATH", `${w}.template: must be a relative path inside the plugin ("templates/x"); ".." and absolute paths are refused`);
    if (typeof g["target"] !== "string" || !safeRelative(g["target"].replace(/\{\{\w+\}\}/g, "x"))) push("PSO_PLUGIN_PATH", `${w}.target: must be a relative path inside the project; ".." and absolute paths are refused`);
    const opts = g["options"];
    if (opts !== undefined) {
      if (!isObj(opts)) bad(`${w}.options`, "must be an object of option declarations");
      else for (const [on, od] of Object.entries(opts)) {
        const ow = `${w}.options.${on}`;
        if (!KEBAB.test(on) || RESERVED_OPTIONS.has(on)) bad(ow, `option names are kebab-case and cannot be ${[...RESERVED_OPTIONS].join(", ")}`);
        if (!isObj(od)) { bad(ow, "must be an object"); continue; }
        keys(od, ["description", "pattern", "default", "required"], ow, push);
        if (typeof od["description"] !== "string" || !od["description"].trim()) bad(`${ow}.description`, "is required");
        if (od["pattern"] !== undefined && !regexOk(od["pattern"])) bad(`${ow}.pattern`, `must be a valid regular expression of at most ${PLUGIN_LIMITS.pattern} characters`);
        if (od["default"] !== undefined && typeof od["default"] !== "string") bad(`${ow}.default`, "must be a string");
        if (od["required"] !== undefined && typeof od["required"] !== "boolean") bad(`${ow}.required`, "must be true or false");
      }
    }
  });
  list("rules").forEach((r, i) => {
    const w = `rules[${i}]`;
    keys(r, ["id", "summary", "severity", "projects", "runtimes", "files", "forbid", "require", "message", "hint"], w, push);
    if (typeof r["id"] !== "string" || !KEBAB.test(r["id"])) bad(`${w}.id`, "must be kebab-case"); else unique("rule", r["id"], w);
    if (r["severity"] !== "error" && r["severity"] !== "warning") bad(`${w}.severity`, 'must be "error" or "warning"');
    if (r["projects"] !== undefined && !strList(r["projects"], (s) => s === "services" || s === "frontends")) bad(`${w}.projects`, 'must be a non-empty array of "services" and "frontends"');
    if (r["runtimes"] !== undefined && !strList(r["runtimes"], (s) => KEBAB.test(s))) bad(`${w}.runtimes`, "must be a non-empty array of runtime names");
    if (!strList(r["files"], (s) => safeRelative(s.replace(/\*\*?|\?/g, "x")))) push("PSO_PLUGIN_PATH", `${w}.files: must be a non-empty array of relative glob patterns ("src/**/*.ts"); ".." and absolute paths are refused`);
    const has = (k: string) => r[k] !== undefined;
    if (has("forbid") === has("require")) bad(w, 'declare exactly one of "forbid" and "require"');
    for (const k of ["forbid", "require"]) if (has(k) && !regexOk(r[k])) bad(`${w}.${k}`, `must be a valid regular expression of at most ${PLUGIN_LIMITS.pattern} characters`);
    if (typeof r["message"] !== "string" || !r["message"].trim()) bad(`${w}.message`, "is required");
    for (const k of ["summary", "hint"]) if (has(k) && typeof r[k] !== "string") bad(`${w}.${k}`, "must be a string");
  });
  list("commands").forEach((c, i) => {
    const w = `commands[${i}]`;
    keys(c, ["name", "summary", "usage", "args", "entry", "env"], w, push);
    if (typeof c["name"] !== "string" || !KEBAB.test(c["name"])) bad(`${w}.name`, "must be kebab-case"); else unique("command", c["name"], w);
    if (typeof c["summary"] !== "string" || !c["summary"].trim()) bad(`${w}.summary`, "is required");
    const expected = typeof name === "string" && typeof c["name"] === "string" ? `pso ${name}:${c["name"]}` : undefined;
    if (typeof c["usage"] !== "string" || (expected && !(c["usage"] === expected || c["usage"].startsWith(`${expected} `)))) bad(`${w}.usage`, `must start with "${expected ?? "pso <plugin>:<command>"}"`);
    else if (optionsFromUsage(c["usage"]).has("no-cache")) bad(`${w}.usage`, "--no-cache is reserved");
    if (c["args"] !== undefined && (typeof c["args"] !== "number" || !Number.isInteger(c["args"]) || c["args"] < 0 || c["args"] > 20)) bad(`${w}.args`, "must be an integer between 0 and 20");
    if (!safeRelative(c["entry"]) || !ENTRY_EXT.test(c["entry"] as string)) push("PSO_PLUGIN_PATH", `${w}.entry: must be a relative path to a .mjs, .cjs or .js file inside the plugin; ".." and absolute paths are refused`);
    if (c["env"] !== undefined && !(Array.isArray(c["env"]) && c["env"].every((e) => typeof e === "string" && ENV_NAME.test(e) && !FORBIDDEN_ENV.test(e)))) bad(`${w}.env`, "must be an array of UPPER_SNAKE_CASE variable names; PSO_*, NODE_OPTIONS, NODE_PATH, LD_* and DYLD_* are refused");
  });
  const nothing = ["generators", "rules", "commands"].every((k) => !Array.isArray(raw[k]) || (raw[k] as unknown[]).length === 0);
  if (nothing && !problems.length) bad(PLUGIN_MANIFEST, "contributes nothing: declare at least one generator, rule or command");
  return problems.length ? { problems } : { manifest: raw as unknown as PluginManifest, problems };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// integrity and containment

/**
 * `sha256-<hex>` over every file of the plugin (path and content hash, in a fixed order), node_modules and .git excepted. Links are
 * never followed: a plugin that contains one is refused (it could make PSO read or render files outside the plugin).
 */
export function pluginIntegrity(root: string): { integrity?: string; problems: Array<{ code: string; message: string }> } {
  const { files, issues } = walkFiles(root, { ignore: IGNORED, maxFiles: PLUGIN_LIMITS.files + 1 });
  const problems: Array<{ code: string; message: string }> = [];
  for (const i of issues) problems.push(i.code === "PSO_FS_SYMLINK_SKIPPED" ? { code: "PSO_PLUGIN_LINK", message: `${posixRel(root, i.path)}: links are not allowed inside a plugin` } : { code: "PSO_PLUGIN_TOO_LARGE", message: `${posixRel(root, i.path)}: ${i.message}` });
  if (files.length > PLUGIN_LIMITS.files) problems.push({ code: "PSO_PLUGIN_TOO_LARGE", message: `more than ${PLUGIN_LIMITS.files} files` });
  if (problems.length) return { problems };
  const h = createHash("sha256");
  let total = 0;
  for (const f of files.map((x) => posixRel(root, x)).sort()) {
    const buf = readFileSync(join(root, ...f.split("/")));
    total += buf.length;
    if (total > PLUGIN_LIMITS.bytes) return { problems: [{ code: "PSO_PLUGIN_TOO_LARGE", message: `more than ${PLUGIN_LIMITS.bytes} bytes` }] };
    h.update(f).update("\0").update(createHash("sha256").update(buf).digest("hex")).update("\n");
  }
  return { integrity: `sha256-${h.digest("hex")}`, problems };
}

const posixRel = (root: string, p: string): string => relative(root, p).split(sep).join("/");

/** the canonical path of `rel` inside `root`, or undefined when it does not exist or escapes the plugin */
export function insidePlugin(root: string, rel: string, kind: "file" | "dir"): string | undefined {
  const abs = join(root, ...rel.split("/"));
  let real: string;
  try { real = realpathSync(abs); } catch { return undefined; }
  if (!isInside(root, real)) return undefined;
  const st = statSync(real, { throwIfNoEntry: false });
  return st && (kind === "file" ? st.isFile() : st.isDirectory()) ? real : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// loading

/** where a plugin source given to `plugin:add` lives: a folder path, or an installed npm package of the workspace */
export function resolvePluginSource(workspaceRoot: string, cwd: string, source: string): string | undefined {
  const asPath = resolve(cwd, source);
  if (existsSync(join(asPath, PLUGIN_MANIFEST)) || /^(\.|\/|[A-Za-z]:)/.test(source) || source.includes("\\")) return asPath;
  if (/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(source)) return join(workspaceRoot, "node_modules", ...source.split("/"));
  return undefined;
}

/** checks the `plugins` entries of the workspace file (shape only) */
export function lockEntries(config: WorkspaceConfig): { entries: PluginLock[]; problems: Diagnostic[] } {
  const raw = (config as unknown as Record<string, unknown>)["plugins"];
  const problems: Diagnostic[] = [];
  if (raw === undefined) return { entries: [], problems };
  if (!Array.isArray(raw)) return { entries: [], problems: [diag("error", "PSO_PLUGIN_LOCK_SHAPE", `"plugins" must be an array`, "Manage it with `pso plugin:add` and `pso plugin:remove`")] };
  const entries: PluginLock[] = [];
  const names = new Set<string>();
  raw.forEach((e: unknown, i) => {
    const w = `plugins[${i}]`;
    if (!isObj(e)) { problems.push(diag("error", "PSO_PLUGIN_LOCK_SHAPE", `${w} must be an object`)); return; }
    const extra = Object.keys(e).filter((k) => !["name", "path", "version", "integrity"].includes(k));
    const okShape = typeof e["name"] === "string" && KEBAB.test(e["name"]) && typeof e["version"] === "string" && typeof e["integrity"] === "string" && /^sha256-[0-9a-f]{64}$/.test(e["integrity"]) && safeRelative(e["path"]);
    if (extra.length || !okShape) { problems.push(diag("error", "PSO_PLUGIN_LOCK_SHAPE", `${w} must be { name, path, version, integrity } with a relative path inside the workspace${extra.length ? ` (unknown key ${extra.map((k) => `"${k}"`).join(", ")})` : ""}`, "Manage it with `pso plugin:add` and `pso plugin:remove`")); return; }
    if (names.has(e["name"] as string)) { problems.push(diag("error", "PSO_PLUGIN_LOCK_SHAPE", `${w}: plugin "${String(e["name"])}" is registered twice`)); return; }
    names.add(e["name"] as string);
    entries.push({ name: e["name"] as string, path: e["path"] as string, version: e["version"] as string, integrity: e["integrity"] as string });
  });
  return { entries, problems };
}

/**
 * Reads one plugin folder: manifest, files, integrity and containment of every path it declares. `pinned` is the registered entry
 * (absent while `plugin:add` examines a candidate). Reads and hashes files; executes nothing.
 */
export function examinePlugin(workspaceRoot: string, lock: PluginLock, pinned: boolean): LoadedPlugin {
  const problems: Diagnostic[] = [];
  const add = (code: string, message: string, hint?: string) => problems.push(diag("error", code, `plugin "${lock.name}": ${message}`, hint));
  const folder = join(workspaceRoot, ...lock.path.split("/"));
  const out: LoadedPlugin = { lock, root: folder, ok: false, problems };
  let root: string;
  try { root = realpathSync(folder); } catch { add("PSO_PLUGIN_MISSING", `folder "${lock.path}" does not exist`, lock.path.startsWith("node_modules/") ? "Install it first (npm install), then retry" : "Restore the folder or `pso plugin:remove` the plugin"); return out; }
  if (!statSync(root).isDirectory()) { add("PSO_PLUGIN_MISSING", `"${lock.path}" is not a folder`); return out; }
  out.root = root;
  const mf = join(root, PLUGIN_MANIFEST);
  if (!existsSync(mf) || lstatSync(mf).isSymbolicLink()) { add("PSO_PLUGIN_MANIFEST_MISSING", `no ${PLUGIN_MANIFEST} in "${lock.path}"`, "A PSO plugin declares what it contributes in pso-plugin.json at its root"); return out; }
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(mf, "utf8").replace(/^\uFEFF/, "")); } catch (e) { add("PSO_PLUGIN_MANIFEST_JSON", `${PLUGIN_MANIFEST} is not valid JSON: ${(e as Error).message}`); return out; }
  const v = validateManifest(raw);
  for (const p of v.problems) add(p.code, p.message, p.hint);
  const integ = pluginIntegrity(root);
  for (const p of integ.problems) add(p.code, p.message);
  if (integ.integrity) out.integrity = integ.integrity;
  if (!v.manifest) return out;
  const m = v.manifest;
  out.manifest = m;
  if (m.name !== lock.name) add("PSO_PLUGIN_NAME_MISMATCH", `the manifest names the plugin "${m.name}"`, "The registered name and the manifest name must be the same");
  try {
    const pkg = join(root, "package.json");
    if (existsSync(pkg)) { const pv = (JSON.parse(readFileSync(pkg, "utf8")) as { version?: unknown }).version; if (typeof pv === "string" && pv !== m.version) add("PSO_PLUGIN_VERSION_MISMATCH", `package.json says version ${pv}, ${PLUGIN_MANIFEST} says ${m.version}`, "Publish the plugin with one version"); }
  } catch { add("PSO_PLUGIN_MANIFEST_JSON", "package.json is not valid JSON"); }
  for (const g of m.generators ?? []) if (!insidePlugin(root, g.template, "dir")) add("PSO_PLUGIN_PATH", `generator "${g.name}": template folder "${g.template}" does not exist inside the plugin`);
  for (const c of m.commands ?? []) if (!insidePlugin(root, c.entry, "file")) add("PSO_PLUGIN_PATH", `command "${c.name}": entry "${c.entry}" does not exist inside the plugin`);
  if (pinned && integ.integrity) {
    if (m.version !== lock.version || integ.integrity !== lock.integrity) {
      add("PSO_PLUGIN_INTEGRITY", `the files changed since the plugin was registered (version ${lock.version} -> ${m.version}, integrity ${lock.integrity.slice(0, 19)}... -> ${integ.integrity.slice(0, 19)}...); nothing it contributes is used`, `Review the change, then \`pso plugin:update ${lock.name}\` to accept it`);
    }
  }
  out.ok = problems.length === 0;
  return out;
}

/** names a plugin contributes, as CLI command names */
export function contributedCommands(m: PluginManifest): Array<{ command: string; kind: "generator" | "command"; name: string }> {
  return [...(m.generators ?? []).map((g) => ({ command: `make:${g.name}`, kind: "generator" as const, name: g.name })), ...(m.commands ?? []).map((c) => ({ command: `${m.name}:${c.name}`, kind: "command" as const, name: c.name }))];
}

/** refuses names that are, or would shadow, built-in commands and names that another plugin already contributes */
export function collisions(plugins: LoadedPlugin[]): void {
  const builtins = new Set([...builtinNames(), ...NOT_IMPLEMENTED]);
  const namespaces = new Set([...builtins].filter((n) => n.includes(":")).map((n) => n.slice(0, n.indexOf(":"))));
  const owner = new Map<string, string>();
  for (const p of plugins) {
    if (!p.manifest) continue;
    const name = p.manifest.name;
    const add = (message: string) => { p.problems.push(diag("error", "PSO_PLUGIN_COLLISION", `plugin "${name}": ${message}`, "A plugin can never replace or shadow a built-in command; rename what it contributes")); p.ok = false; };
    if (builtins.has(name) || namespaces.has(name)) add(`its name is a built-in command or command family ("${name}")`);
    for (const c of contributedCommands(p.manifest)) {
      if (builtins.has(c.command)) add(`\`pso ${c.command}\` is a built-in command`);
      const prev = owner.get(c.command);
      if (prev && prev !== name) add(`\`pso ${c.command}\` is already contributed by plugin "${prev}"`);
      else owner.set(c.command, name);
    }
  }
}

/** Every registered plugin, examined and checked for collisions. Never throws; problems are diagnostics. */
export function loadPlugins(workspaceRoot: string, config: WorkspaceConfig): { plugins: LoadedPlugin[]; diagnostics: Diagnostic[] } {
  const { entries, problems } = lockEntries(config);
  const plugins = entries.map((e) => examinePlugin(workspaceRoot, e, true));
  collisions(plugins);
  return { plugins, diagnostics: [...problems, ...plugins.flatMap((p) => p.problems)] };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// rules (run by `pso validate`)

export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") { if (glob[i + 2] === "/") { re += "(?:.*/)?"; i += 2; } else { re += ".*"; i++; } }
      else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const SCAN_IGNORED = new Set(["node_modules", "dist", "target", ".git", ".pso", "build", ".infra"]);

/** The findings of the rules of every healthy plugin over the projects of the workspace. Files are read as text; nothing is run. */
export function ruleFindings(workspaceRoot: string, config: WorkspaceConfig, plugins: LoadedPlugin[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  const projects = [
    ...config.services.map((s) => ({ kind: "services" as const, path: s.path, runtime: s.runtime as string })),
    ...(config.frontends ?? []).map((f) => ({ kind: "frontends" as const, path: f.path, runtime: (f.framework ?? "react") as string })),
  ];
  const listing = new Map<string, string[]>();
  const filesOf = (path: string): string[] => {
    let l = listing.get(path);
    if (!l) {
      const dir = join(workspaceRoot, ...path.split("/"));
      l = existsSync(dir) ? walkFiles(dir, { ignore: SCAN_IGNORED }).files.map((f) => posixRel(dir, f)).sort() : [];
      listing.set(path, l);
    }
    return l;
  };
  for (const p of plugins) {
    if (!p.ok || !p.manifest) continue;
    for (const r of p.manifest.rules ?? []) {
      const kinds = r.projects ?? ["services"];
      const globs = r.files.map(globToRegExp);
      const re = new RegExp((r.forbid ?? r.require)!, "m");
      for (const proj of projects) {
        if (!kinds.includes(proj.kind) || (r.runtimes && !r.runtimes.includes(proj.runtime))) continue;
        for (const rel of filesOf(proj.path)) {
          if (!globs.some((g) => g.test(rel))) continue;
          const abs = join(workspaceRoot, ...proj.path.split("/"), ...rel.split("/"));
          const st = statSync(abs, { throwIfNoEntry: false });
          if (!st || st.size > PLUGIN_LIMITS.scannedFile) continue;
          const text = readFileSync(abs, "utf8");
          const m = re.exec(text);
          const file = `${proj.path}/${rel}`;
          const head = `${p.manifest.name}/${r.id}: ${r.message}`;
          if (r.forbid !== undefined && m) out.push({ code: "PSO_PLUGIN_RULE", severity: r.severity, message: `${head} (line ${text.slice(0, m.index).split("\n").length})`, file, ...(r.hint ? { hint: r.hint } : {}) });
          if (r.require !== undefined && !m) out.push({ code: "PSO_PLUGIN_RULE", severity: r.severity, message: head, file, ...(r.hint ? { hint: r.hint } : {}) });
        }
      }
    }
  }
  return out;
}

/** What `pso validate` adds for plugins: registration and manifest problems, then the findings of their rules. */
export function pluginDiagnostics(workspaceRoot: string, config: WorkspaceConfig): Diagnostic[] {
  const { plugins, diagnostics } = loadPlugins(workspaceRoot, config);
  return [...diagnostics, ...ruleFindings(workspaceRoot, config, plugins)];
}
