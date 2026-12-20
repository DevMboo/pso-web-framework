import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { INFRA_DIR, InfraError } from "./contract.ts";
import { abs, readText, sha256, toPosix } from "./fsutil.ts";

/**
 * One infrastructure folder per workspace (0.3.1).
 *
 * Everything about a workspace's infrastructure lives under `.infra/`. Most of it is generated or secret and never committed: the
 * development authority and certificates, secrets, identity keys, rendered configuration, provisioning state, published sites, deployment
 * records, backups and logs. Two sub-folders are the exception and ARE committed:
 *
 *   .infra/custom/     the workspace's own infrastructure files: compose overrides, host scripts, systemd units, nginx snippets, runbooks.
 *                      PSO never writes, renders, overwrites or deletes anything here (except moving files in, on request, with
 *                      `pso infra:consolidate --include-custom`).
 *   .infra/dispatch/   the local development broker files `pso dispatch:install` writes once (never overwritten afterwards).
 *
 * Version control follows an allow-list, written twice on purpose: in the workspace `.gitignore` and in `.infra/.gitignore`. Anything new
 * PSO creates under `.infra/` is therefore ignored by default, and the key material stays out of Git even if one of the two files is
 * deleted. Before 0.3.1 the whole folder was ignored (`.infra/`), which left no committed place for the workspace's own files and made
 * projects keep a second, root-level `infra/` folder.
 */
export const INFRA_CUSTOM = "custom";
export const INFRA_DISPATCH = "dispatch";
export const INFRA_CUSTOM_DIR = `${INFRA_DIR}/${INFRA_CUSTOM}`;
export const INFRA_DISPATCH_DIR = `${INFRA_DIR}/${INFRA_DISPATCH}`;
/** the sub-folders of `.infra/` that are committed */
export const INFRA_TRACKED = [INFRA_CUSTOM, INFRA_DISPATCH] as const;

const ROOT_HEADER = "# PSO infrastructure (.infra/): key material, secrets, state and generated configuration are never committed,";
const ROOT_HEADER_2 = "# except .infra/custom/ (your own infrastructure files) and .infra/dispatch/ (local development brokers)";
/** the block PSO keeps in the workspace .gitignore */
export const ROOT_IGNORE_BLOCK = [ROOT_HEADER, ROOT_HEADER_2, `${INFRA_DIR}/*`, `!${INFRA_DIR}/.gitignore`, ...INFRA_TRACKED.map((d) => `!${INFRA_DIR}/${d}/`)];
/** `.infra/.gitignore` */
export const INFRA_IGNORE_FILE = [
  "# Managed by PSO. Everything in .infra/ is generated or secret and stays out of version control, except:",
  "#   custom/    your own infrastructure files (PSO never writes there)",
  "#   dispatch/  local development brokers (written once by pso dispatch:install)",
  "/*",
  "!/.gitignore",
  ...INFRA_TRACKED.map((d) => `!/${d}/`),
  "",
].join("\n");
/** README written into .infra/custom/ when a workspace is created or consolidated (a committed file, so the folder exists in Git) */
// -------------------------------------------------------------------------------------------------------------------------------------
// the CLI's local work state: .infra/work/ (before 0.3.1: a root .pso/ folder)

/**
 * What the CLI keeps about the work on THIS machine: the registry of the services `pso dev` started, their logs, the test run history
 * and reports, Studio's API Client history and preview site, and the artifacts of `pso build`. None of it is infrastructure of an
 * environment, none of it is committed, and all of it can be deleted (it is recreated by the next command). It lives in .infra/work/ so a
 * workspace has one hidden folder for what PSO generates, and the allow-list keeps it out of Git like the rest of .infra/.
 *
 * Each project still has its own `.pso/` (generated frontend code, the vendored development kit of a native service, raw test results):
 * those files must sit inside the project, because the project's build and its Docker build context read them.
 */
export const INFRA_WORK = "work";
export const INFRA_WORK_DIR = `${INFRA_DIR}/${INFRA_WORK}`;
/** the workspace-level folder of the CLI before 0.3.1 */
export const LEGACY_WORK_DIR = ".pso";
/** what the CLI wrote in the root .pso/ folder before 0.3.1 (anything else found there is reported, never moved) */
export const WORK_ENTRIES = ["registry.json", "logs", "testing", "studio", "studio-site", "artifacts", "README.md"] as const;
export const WORK_README = [
  "# .infra/work",
  "",
  "Local work state of the PSO CLI on this machine. Not committed, and safe to delete: the next command recreates what it needs.",
  "",
  "| Path | Written by | Content |",
  "|---|---|---|",
  "| `registry.json` | `pso dev` | the services it started: process ids, ports, health (read by `pso services:*` and Studio) |",
  "| `logs/<service>.log` | `pso dev` | each service's output; a new session starts a new file |",
  "| `testing/runs/` | `pso test` | the run history (`pso test --failed`, `pso test:history`): the newest 50 runs are kept |",
  "| `testing/reports/` | `pso test --report` | exported reports (JSON, JUnit, HTML): the newest 30 are kept |",
  "| `studio/`, `studio-site/` | `pso studio` | API Client history and collections, the frontend preview site |",
  "| `artifacts/` | `pso build` | packaged services with their checksums |",
  "| `cache/discovery.json` | every command that analyses sources (`pso validate`, `routes:list`, ...) | what the static analysers extracted from each unchanged file (incremental discovery; `PSO_NO_CACHE=1` bypasses it) |",
  "",
].join("\n");

/**
 * The absolute path of `.infra/work/<sub...>`. A root `.pso/` folder of an earlier version is adopted first (renamed, when it holds only
 * what the CLI writes there), so its history and registry are not lost. Nothing else is created: readers use this, writers ensureWorkDir.
 */
export function workPath(root: string, ...sub: string[]): string {
  adoptLegacyWork(root);
  return join(root, INFRA_DIR, INFRA_WORK, ...sub);
}
/** Creates `.infra/work/<sub...>` (with its README and, in a workspace that has none, the .infra/ ignore rules) and returns its path. */
export function ensureWorkDir(root: string, ...sub: string[]): string {
  const base = workPath(root);
  mkdirSync(join(base, ...sub), { recursive: true });
  if (!existsSync(join(base, "README.md"))) writeFileSync(join(base, "README.md"), WORK_README);
  // a workspace made without .infra/ (the flat 0.1 layout): the work state must not become visible to Git
  const inner = join(root, INFRA_DIR, ".gitignore");
  if (!existsSync(inner)) writeFileSync(inner, INFRA_IGNORE_FILE);
  return join(base, ...sub);
}
/** Renames a pre-0.3.1 root .pso/ into .infra/work/ when that is safe (only known entries, no .infra/work yet). Returns whether it did. */
export function adoptLegacyWork(root: string): boolean {
  const legacy = join(root, LEGACY_WORK_DIR), target = join(root, INFRA_DIR, INFRA_WORK);
  if (!isDir(legacy) || existsSync(target)) return false;
  const names = listDir(legacy);
  if (!names.every((n) => (WORK_ENTRIES as readonly string[]).includes(n))) return false;
  try {
    mkdirSync(join(root, INFRA_DIR), { recursive: true });
    if (!existsSync(join(root, INFRA_DIR, ".gitignore"))) writeFileSync(join(root, INFRA_DIR, ".gitignore"), INFRA_IGNORE_FILE);
    renameSync(legacy, target);
    if (!existsSync(join(target, "README.md"))) writeFileSync(join(target, "README.md"), WORK_README);
    return true;
  } catch { return false; } // a file held open (a running pso dev of an older version): pso infra:consolidate reports it
}

export const CUSTOM_README = [
  "# .infra/custom",
  "",
  "This workspace's own infrastructure files, committed with the code: compose overrides, scripts and services for the deployment host,",
  "nginx snippets, runbooks. Keep them here instead of a second infrastructure folder at the root of the workspace.",
  "",
  "PSO never writes, renders or deletes anything in this folder. Generated files, certificates and secrets live in the rest of `.infra/`,",
  "which is not committed. Never put a key, certificate key or secret value here: this folder is committed.",
  "",
].join("\n");

/** Rules PSO wrote before 0.3.1 (or that ignore the whole folder): they hide .infra/custom/ and must give way to the allow-list. */
// `.infra`, `.infra/` and `.infra/**` (with or without a leading /) hide the whole folder: Git cannot re-include .infra/custom/ under them.
// `.infra/*` is the allow-list's own first line and is NOT one of them (it ignores the children, which the negations can re-include).
const WHOLE_FOLDER = /^\/?\.infra(\/|\/\*\*)?$/;
const OLD_HEADER = "# PSO infrastructure (.infra/): key material, secrets, state and generated configuration are never committed";
const lines = (s: string): string[] => s.split(/\r?\n/);

export interface IgnoreRulesStatus {
  ok: boolean;
  /** the workspace .gitignore ignores the whole folder (pre-0.3.1 rule): .infra/custom/ cannot be committed */
  wholeFolder: boolean;
  /** the workspace .gitignore has the allow-list */
  rootAllowList: boolean;
  /** .infra/.gitignore is PSO's current file */
  inner: boolean;
  reasons: string[];
}

export function ignoreRulesStatus(root: string): IgnoreRulesStatus {
  const gi = lines(readText(join(root, ".gitignore")) ?? "").map((l) => l.trim());
  const wholeFolder = gi.some((l) => WHOLE_FOLDER.test(l));
  const rootAllowList = ROOT_IGNORE_BLOCK.filter((l) => !l.startsWith("#")).every((l) => gi.includes(l));
  const inner = (readText(join(root, INFRA_DIR, ".gitignore")) ?? "").replace(/\r\n/g, "\n") === INFRA_IGNORE_FILE;
  const reasons: string[] = [];
  if (wholeFolder) reasons.push(".gitignore ignores the whole .infra/ folder (rule from before 0.3.1): .infra/custom/ cannot be committed");
  if (!rootAllowList) reasons.push(".gitignore does not have the .infra/ allow-list");
  if (!inner) reasons.push(".infra/.gitignore is missing or outdated");
  return { ok: !wholeFolder && rootAllowList && inner, wholeFolder, rootAllowList, inner, reasons };
}

/**
 * Brings both ignore files to the allow-list. In the workspace .gitignore only PSO's own lines are touched: a whole-folder `.infra/` rule
 * and its pre-0.3.1 comment are removed, the current block is appended when it is not there. Every other line stays as it was.
 * Returns the files written (workspace-relative).
 */
export function writeIgnoreRules(root: string): string[] {
  const wrote: string[] = [];
  const giFile = join(root, ".gitignore");
  const cur = readText(giFile) ?? "";
  const eol = cur.includes("\r\n") ? "\r\n" : "\n";
  const kept = lines(cur).filter((l) => !WHOLE_FOLDER.test(l.trim()) && l.trim() !== OLD_HEADER);
  const have = new Set(kept.map((l) => l.trim()));
  const missing = ROOT_IGNORE_BLOCK.filter((l) => !l.startsWith("#") && !have.has(l));
  let next = kept.join(eol);
  if (missing.length) {
    const block = missing.length === ROOT_IGNORE_BLOCK.length - 2 ? ROOT_IGNORE_BLOCK : missing;
    next = `${next.replace(/(\r?\n)*$/, "")}${next.trim() ? eol : ""}${block.join(eol)}${eol}`;
  } else if (next && !next.endsWith("\n")) next += eol;
  if (next !== cur) { writeFileSync(giFile, next); wrote.push(".gitignore"); }
  const innerFile = join(root, INFRA_DIR, ".gitignore");
  if ((readText(innerFile) ?? "").replace(/\r\n/g, "\n") !== INFRA_IGNORE_FILE) { mkdirSync(dirname(innerFile), { recursive: true }); writeFileSync(innerFile, INFRA_IGNORE_FILE); wrote.push(`${INFRA_DIR}/.gitignore`); }
  return wrote;
}

// -------------------------------------------------------------------------------------------------------------------------------------
// consolidation: one folder instead of `infra/` + `.infra/`

/** root-level folders the 0.1 commands default to (tls:init, idp:dev, security:keys): reported, never moved (those commands still use them) */
const LEGACY_DIRS: Record<string, string> = {
  tls: "development certificates of `pso tls:init` (0.1 workflow without pso.infra.json; pso infra:apply keeps them in .infra/certs/)",
  idp: "development key server of `pso idp:dev` (0.1 workflow; the pso-dev identity of pso.infra.json keeps it in .infra/identity/)",
  keys: "token signing keys of `pso security:keys` (0.1 workflow)",
};

export type ConsolidationKind = "move" | "duplicate" | "conflict" | "custom" | "legacy" | "ignore-rules" | "readme";
export interface ConsolidationStep {
  kind: ConsolidationKind;
  /** workspace-relative paths */
  from?: string;
  to?: string;
  detail: string;
  /** done by `--apply` (false: reported only, or needs a flag) */
  applies: boolean;
}
export interface ReferenceHit {
  file: string; line: number; text: string; from: string; to: string;
  /** why the file is never rewritten (a database migration: its checksum is recorded by the migration tool) */
  frozen?: string;
}

/**
 * Database migrations are never rewritten, not even a comment: Flyway, Liquibase and the other tools record a checksum of every applied
 * migration and refuse to start when it changes. A reference in one is reported only.
 */
const FROZEN = /(^|\/)(db\/migration|db\/changelog|migrations|Migrations|alembic\/versions|database\/migrations)\//;
export const frozenReason = (file: string): string | undefined => (FROZEN.test(file) ? "database migration: its checksum is recorded when it is applied, so it is never rewritten" : undefined);
export interface ConsolidationPlan {
  steps: ConsolidationStep[];
  /** text in the workspace that names a path being moved (rewritten with `rewriteReferences`) */
  references: ReferenceHit[];
  changes: number;
  includeCustom: boolean;
}

const SKIP_SCAN = new Set(["node_modules", ".git", "target", "dist", "build", ".pso", INFRA_DIR, "vendor", ".venv", "venv", "__pycache__", "obj", "bin", ".gradle", ".next", "coverage", ".hallmark"]);
const TEXT_EXT = /\.(md|txt|sh|bash|ps1|cmd|bat|ya?ml|json|jsonc|conf|ini|toml|env|service|timer|properties|xml|sql|java|kt|ts|tsx|js|mjs|cjs|py|php|cs|go|rs|html|css|dockerfile)$|^(Dockerfile|Makefile|Procfile|README|[^.]+)$/i;

function listDir(d: string): string[] { try { return readdirSync(d).sort(); } catch { return []; } }
// lstat: a link is never walked into (neither when scanning nor when moving)
const isDir = (p: string): boolean => { try { return lstatSync(p).isDirectory(); } catch { return false; } };
function filesUnder(d: string): string[] {
  const out: string[] = [];
  const walk = (x: string) => { for (const n of listDir(x)) { const p = join(x, n); if (isDir(p)) walk(p); else out.push(p); } };
  if (isDir(d)) walk(d); else if (existsSync(d)) out.push(d);
  return out;
}
const sameContent = (a: string, b: string): boolean => {
  const fa = filesUnder(a), fb = filesUnder(b);
  if (fa.length !== fb.length) return false;
  const key = (base: string, f: string) => toPosix(f.slice(base.length));
  const mb = new Map(fb.map((f) => [key(b, f), f]));
  return fa.every((f) => { const o = mb.get(key(a, f)); return !!o && sha256(readFileSync(f)) === sha256(readFileSync(o)); });
};

/** The moves of a consolidation, as text replacements: `infra/dispatch/x` -> `.infra/dispatch/x`, `infra/<custom>` -> `.infra/custom/<custom>`. */
function rewrites(steps: ConsolidationStep[]): Array<{ from: string; to: string }> {
  return steps.filter((s) => (s.kind === "move" || s.kind === "duplicate" || s.kind === "custom") && s.applies && s.from && s.to).map((s) => ({ from: s.from!, to: s.to! }));
}

/**
 * Finds `infra/...` paths in the workspace's text files, as a workspace-relative reference: preceded by the start of a line, a space, a
 * quote, a backtick, a bracket or `./`. `.infra/...`, `foo-infra/...` and absolute paths such as `/srv/infra/...` are not references to
 * the folder being moved. `$ROOT/infra/...` is not recognized either (reported only when `./` or a delimiter precedes it).
 */
export function findReferences(root: string, moves: Array<{ from: string; to: string }>): ReferenceHit[] {
  if (!moves.length) return [];
  const hits: ReferenceHit[] = [];
  const re = /(^|[\s"'`(\[{=,:])(\.\/)?(infra\/[A-Za-z0-9._\/-]*)/g;
  const walk = (dir: string) => {
    for (const n of listDir(dir)) {
      const p = join(dir, n);
      if (isDir(p)) { if (!SKIP_SCAN.has(n) && !(dir === root && n === "infra")) walk(p); continue; }
      if (!TEXT_EXT.test(n)) continue;
      let st; try { st = statSync(p); } catch { continue; }
      if (st.size > 1_000_000) continue;
      const text = readText(p);
      if (text === undefined || text.includes("\u0000")) continue;
      const rel = toPosix(p.slice(root.length + 1));
      lines(text).forEach((line, i) => {
        for (const m of line.matchAll(re)) {
          const path = m[3]!;
          const mv = moves.find((x) => path === x.from || path.startsWith(`${x.from}/`) || path === `${x.from}/`);
          if (mv) { const frozen = frozenReason(rel); hits.push({ file: rel, line: i + 1, text: line.trim().slice(0, 200), from: mv.from, to: mv.to, ...(frozen ? { frozen } : {}) }); }
        }
      });
    }
  };
  walk(root);
  // the files that are themselves being moved are scanned at their current place
  for (const mv of moves) for (const f of filesUnder(abs(root, mv.from))) {
    if (!TEXT_EXT.test(f.split(/[\\/]/).pop()!)) continue;
    const text = readText(f); if (text === undefined || text.includes("\u0000")) continue;
    const rel = toPosix(f.slice(root.length + 1));
    lines(text).forEach((line, i) => { for (const m of line.matchAll(re)) { const path = m[3]!; const x = moves.find((y) => path === y.from || path.startsWith(`${y.from}/`)); if (x) hits.push({ file: rel, line: i + 1, text: line.trim().slice(0, 200), from: x.from, to: x.to }); } });
  }
  return hits;
}

export function planConsolidation(root: string, o: { includeCustom?: boolean } = {}): ConsolidationPlan {
  const includeCustom = o.includeCustom === true;
  const steps: ConsolidationStep[] = [];
  const legacyRoot = join(root, "infra");
  for (const n of listDir(legacyRoot)) {
    const from = `infra/${n}`;
    if (n === INFRA_DISPATCH && isDir(join(legacyRoot, n))) {
      // written by `pso dispatch:install` before 0.3.1: PSO's own files, moved file by file
      for (const f of listDir(join(legacyRoot, n))) {
        const src = `infra/${n}/${f}`, dst = `${INFRA_DISPATCH_DIR}/${f}`;
        if (!existsSync(abs(root, dst))) steps.push({ kind: "move", from: src, to: dst, detail: "local development broker written by pso dispatch:install before 0.3.1", applies: true });
        else if (sameContent(abs(root, src), abs(root, dst))) steps.push({ kind: "duplicate", from: src, to: dst, detail: `identical copy of ${dst}: removed`, applies: true });
        else steps.push({ kind: "conflict", from: src, to: dst, detail: `${dst} exists with different content: both kept, compare them and delete one`, applies: false });
      }
      continue;
    }
    const to = `${INFRA_CUSTOM_DIR}/${n}`;
    if (existsSync(abs(root, to))) steps.push(sameContent(abs(root, from), abs(root, to))
      ? { kind: "duplicate", from, to, detail: `identical copy of ${to}: removed`, applies: includeCustom }
      : { kind: "conflict", from, to, detail: `${to} exists with different content: both kept`, applies: false });
    else steps.push({ kind: "custom", from, to, detail: includeCustom ? "the workspace's own infrastructure files" : "the workspace's own infrastructure files: moved with --include-custom", applies: includeCustom });
  }
  // the CLI's work state of an earlier version (root .pso/): its own entries move into .infra/work/, anything else is reported
  if (isDir(join(root, LEGACY_WORK_DIR))) for (const n of listDir(join(root, LEGACY_WORK_DIR))) {
    const from = `${LEGACY_WORK_DIR}/${n}`, to = `${INFRA_WORK_DIR}/${n}`;
    if (!(WORK_ENTRIES as readonly string[]).includes(n)) steps.push({ kind: "legacy", from, detail: "not the CLI's workspace state (a project's own .pso/ entry, or a file of yours): left in place", applies: false });
    else if (!existsSync(abs(root, to))) steps.push({ kind: "move", from, to, detail: "local work state of the CLI (written before 0.3.1 in .pso/)", applies: true });
    else if (sameContent(abs(root, from), abs(root, to))) steps.push({ kind: "duplicate", from, to, detail: `identical copy of ${to}: removed`, applies: true });
    else steps.push({ kind: "conflict", from, to, detail: `${to} exists with different content: both kept (both are local state: delete the older one)`, applies: false });
  }
  for (const [n, why] of Object.entries(LEGACY_DIRS)) if (isDir(join(root, n))) steps.push({ kind: "legacy", from: `${n}/`, detail: `${why}: left in place`, applies: false });
  const ig = ignoreRulesStatus(root);
  if (!ig.ok) steps.push({ kind: "ignore-rules", detail: ig.reasons.join("; "), applies: true });
  if (!existsSync(join(root, INFRA_CUSTOM_DIR, "README.md"))) steps.push({ kind: "readme", to: `${INFRA_CUSTOM_DIR}/README.md`, detail: "explains the committed folder for the workspace's own files", applies: true });
  const references = findReferences(root, rewrites(steps).concat(steps.filter((s) => s.kind === "custom" && !s.applies).map((s) => ({ from: s.from!, to: s.to! }))));
  return { steps, references, changes: steps.filter((s) => s.applies).length, includeCustom };
}

export interface ConsolidationResult {
  moved: Array<{ from: string; to: string }>;
  removed: string[];
  wrote: string[];
  rewritten: Array<{ file: string; count: number; backup: string }>;
  /** references to a moved path that were not rewritten (file at its place after the move) */
  pending: ReferenceHit[];
}

/** Where a workspace file is after the moves. */
export function placeAfter(file: string, moved: Array<{ from: string; to: string }>): string {
  const mv = moved.find((m) => file === m.from || file.startsWith(`${m.from}/`));
  return mv ? `${mv.to}${file.slice(mv.from.length)}` : file;
}

const moveInto = (src: string, dst: string): void => {
  mkdirSync(dirname(dst), { recursive: true });
  try { renameSync(src, dst); return; } catch (e) {
    // another volume, or a file held open on Windows: copy, then remove the original. Never through a link: a copy that follows a link
    // (or a Windows junction) and a recursive delete of the original can destroy what the link points to.
    if (hasLink(src)) throw new InfraError(`${src} could not be renamed (${(e as Error).message}) and contains a link: move it yourself`, "PSO_INFRA_CONSOLIDATE_LINK");
  }
  if (isDir(src)) for (const f of filesUnder(src)) { const t = join(dst, f.slice(src.length)); mkdirSync(dirname(t), { recursive: true }); copyFileSync(f, t); }
  else copyFileSync(src, dst);
  rmSync(src, { recursive: true, force: true });
};
function hasLink(p: string): boolean {
  let st; try { st = lstatSync(p); } catch { return false; }
  if (st.isSymbolicLink()) return true;
  return st.isDirectory() && listDir(p).some((n) => hasLink(join(p, n)));
}
const removeEmptyUp = (root: string, rel: string): void => {
  let d = abs(root, rel);
  while (d.startsWith(root) && d !== root && isDir(d) && listDir(d).length === 0) { rmdirSync(d); d = dirname(d); }
};

/** Rewrites the references found by the plan (`infra/x` -> its new place) and keeps a copy of every changed file under .infra/backups/<tx>/. */
export function rewriteReferences(root: string, plan: ConsolidationPlan, moved: Array<{ from: string; to: string }>, tx: string): ConsolidationResult["rewritten"] {
  const byFile = new Map<string, ReferenceHit[]>();
  for (const h of plan.references) if (!h.frozen && moved.some((m) => m.from === h.from)) byFile.set(h.file, [...(byFile.get(h.file) ?? []), h]);
  const out: ConsolidationResult["rewritten"] = [];
  const re = /(^|[\s"'`(\[{=,:])(\.\/)?(infra\/[A-Za-z0-9._\/-]*)/g;
  for (const [file0] of byFile) {
    // a file that was moved is rewritten at its new place
    const file = placeAfter(file0, moved);
    const p = abs(root, file);
    const text = readText(p); if (text === undefined) continue;
    let count = 0;
    const next = text.replace(re, (whole, pre: string, dot: string | undefined, path: string) => {
      const m = moved.find((x) => path === x.from || path.startsWith(`${x.from}/`));
      if (!m) return whole;
      count++;
      return `${pre}${dot ?? ""}${m.to}${path.slice(m.from.length)}`;
    });
    if (!count) continue;
    const backup = `${INFRA_DIR}/backups/${tx}/${file}`;
    mkdirSync(dirname(abs(root, backup)), { recursive: true });
    writeFileSync(abs(root, backup), text);
    writeFileSync(p, next);
    out.push({ file, count, backup });
  }
  return out;
}

export function applyConsolidation(root: string, plan: ConsolidationPlan, o: { rewriteReferences?: boolean; tx?: string } = {}): ConsolidationResult {
  const res: ConsolidationResult = { moved: [], removed: [], wrote: [], rewritten: [], pending: [] };
  const tx = o.tx ?? `consolidate-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}`;
  for (const s of plan.steps.filter((x) => x.applies)) {
    switch (s.kind) {
      case "move": case "custom": moveInto(abs(root, s.from!), abs(root, s.to!)); res.moved.push({ from: s.from!, to: s.to! }); removeEmptyUp(root, dirname(s.from!)); break;
      case "duplicate": rmSync(abs(root, s.from!), { recursive: true, force: true }); res.removed.push(s.from!); res.moved.push({ from: s.from!, to: s.to! }); removeEmptyUp(root, dirname(s.from!)); break;
      case "ignore-rules": res.wrote.push(...writeIgnoreRules(root)); break;
      case "readme": mkdirSync(join(root, INFRA_CUSTOM_DIR), { recursive: true }); writeFileSync(join(root, INFRA_CUSTOM_DIR, "README.md"), CUSTOM_README); res.wrote.push(`${INFRA_CUSTOM_DIR}/README.md`); break;
      default: break;
    }
  }
  removeEmptyUp(root, "infra");
  // the work state moved out of a root .pso/ gets the README that says what each entry is
  if (res.moved.some((m) => m.to.startsWith(`${INFRA_WORK_DIR}/`)) && !existsSync(join(root, INFRA_WORK_DIR, "README.md"))) { writeFileSync(join(root, INFRA_WORK_DIR, "README.md"), WORK_README); res.wrote.push(`${INFRA_WORK_DIR}/README.md`); }
  if (o.rewriteReferences) res.rewritten = rewriteReferences(root, plan, res.moved, tx);
  const done = new Set(res.rewritten.map((w) => w.file));
  res.pending = plan.references.filter((h) => res.moved.some((m) => m.from === h.from)).map((h) => ({ ...h, file: placeAfter(h.file, res.moved) })).filter((h) => !done.has(h.file));
  return res;
}
