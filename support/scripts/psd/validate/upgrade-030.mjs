// Update between two 0.x releases (written for 0.2.0-rc.8 -> 0.3.0, used for every later one) on the EXACT distributions, in an isolated temp folder with no Node.js on PATH (no registry, no PATH, no global
// state changed; the user's own installation is never touched): the rc.8 portable ZIP creates a workspace; the signed 0.3.0 package is
// installed with `pso update install`; the workspace is untouched and the 0.3.0 commands work on it; the framework-owned resources (SDK kit,
// toolchain definitions) are installed with the CLI; integrity and repair; explicit rollback to a selected installed version and forward.
//   node support/scripts/psd/validate/upgrade-030.mjs --from-zip <previous portable.zip> --package <new .psopkg> --to <label> [--evidence <dir>]
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const a = process.argv.slice(2);
const flag = (n) => { const i = a.indexOf(`--${n}`); return i < 0 ? undefined : a[i + 1]; };
const fromZip = resolve(flag("from-zip") ?? ""), pkg = resolve(flag("package") ?? ""), to = flag("to");
if (!existsSync(fromZip) || !existsSync(pkg) || !to) { console.error("--from-zip, --package and --to are required"); process.exit(2); }
const BS = String.fromCharCode(92);
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail: ok ? "" : String(detail).slice(0, 600) }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : ` - ${String(detail).slice(0, 500)}`}`); };
const work = mkdtempSync(join(tmpdir(), "psd-upgrade030-"));
const sysDirs = () => { const s = spawnSync("reg", ["query", "HKLM" + BS + "SYSTEM" + BS + "CurrentControlSet" + BS + "Control" + BS + "Session Manager" + BS + "Environment", "/v", "Path"], { encoding: "utf8" }).stdout.match(/Path\s+REG_\w+\s+(.*)/)?.[1] ?? ""; return s.replace(/%([^%]+)%/g, (m, n) => process.env[n] ?? m).split(";").filter((p) => p && !existsSync(join(p, "node.exe"))); };
let ext;
const env = () => ({ ...process.env, PSO_RECIPIENT_HOME: join(work, "no-recipient"), PSO_NO_BROWSER: "1", PATH: [join(ext, "bin"), ...sysDirs()].join(";") });
const term = (cwd, ...args) => { const r = spawnSync(process.env.ComSpec, ["/d", "/c", "pso", ...args], { encoding: "utf8", env: env(), cwd, timeout: 600_000 }); return { ...r, out: `${r.stdout ?? ""}${r.stderr ?? ""}` }; };
const state = () => JSON.parse(readFileSync(join(ext, ".pso-install", "install.json"), "utf8"));
const treeHash = (dir) => { const h = createHash("sha256"); for (const f of readdirSync(dir, { recursive: true }).map(String).sort()) { const p = join(dir, f); if (/^\.infra[\\/]work([\\/]|$)/.test(f)) continue; /* caches and logs, ignored by Git */ if (statSync(p).isFile()) h.update(f.split(BS).join("/")).update(readFileSync(p)); } return h.digest("hex"); };

try {
  const tar = join(process.env.SystemRoot ?? "C:/Windows", "System32", "tar.exe");
  const base = join(work, "Program Files Like"); mkdirSync(base, { recursive: true });
  check("extract the starting portable ZIP (a copy, in a temp folder)", spawnSync(tar, ["-xf", fromZip, "-C", base]).status === 0);
  ext = join(base, readdirSync(base)[0]);
  check("no Node.js on the test PATH", spawnSync(process.env.ComSpec, ["/d", "/c", "where", "node"], { env: { ...process.env, PATH: sysDirs().join(";") } }).status !== 0);
  const fromLabel = /^PSO-Web-(.+)-win-x64-portable\.zip$/.exec(basename(fromZip))?.[1];
  const fromNum = fromLabel.replace(/-.*$/, ""), toNum = to.replace(/-.*$/, ""); // what `pso --version` prints for a label
  let r = term(work, "--version");
  check(`the starting release ${fromLabel} is installed and runs`, r.status === 0 && state().current === fromLabel && r.stdout.trim() === fromNum, `${r.out} | installed ${state().current}`);

  // a user workspace created by rc.8, outside the installation
  const projects = join(work, "My Projects"); mkdirSync(projects, { recursive: true });
  r = term(projects, "create", "workspace", "shop"); const ws = join(projects, "shop");
  check("the starting release creates a workspace", r.status === 0 && existsSync(join(ws, "pso.workspace.json")), r.out);
  r = term(ws, "create", "service", "catalog", "--runtime", "spring-boot", "--db", "postgres"); check("the starting release adds a Spring Boot service", r.status === 0, r.out.slice(-300));
  r = term(ws, "create", "orchestrator", "gateway", "--runtime", "node", "--crud-service", "catalog"); check("the starting release adds an orchestrator", r.status === 0, r.out.slice(-300));
  const wsBefore = treeHash(ws);

  // update with the signed 0.3.0 package, verified by the installed rc.8
  r = term(work, "update", "install", "--package", pkg, "--root", ext);
  check(`pso update install --package (${fromLabel} -> ${to})`, r.status === 0 && state().current === to, r.out.slice(-400));
  r = term(work, "--version"); check(`the CLI reports ${toNum} after the update`, r.status === 0 && r.stdout.trim() === toNum, r.out);
  check("the previous version is kept side by side", existsSync(join(ext, "versions", fromLabel)) && existsSync(join(ext, "versions", to)));
  r = term(work, "update", "list", "--root", ext);
  check("pso update list shows both versions, the new one active", r.status === 0 && new RegExp(`^\\* ${to.replace(/\./g, "\\.")}$`, "m").test(r.stdout) && r.stdout.includes(fromLabel), r.out);
  r = term(work, "integrity", "check", "--full", "--root", ext); check("integrity check --full on the updated installation", r.status === 0, r.out.slice(-400));
  check("the user workspace is untouched by the update", treeHash(ws) === wsBefore);

  // framework-owned resources travel with the CLI (no download, no registry)
  const cli = join(ext, "versions", to, "node_modules", "@pso", "cli");
  const kit = join(cli, "dependency");
  const kitFiles = existsSync(kit) ? readdirSync(kit, { recursive: true }).map(String) : [];
  check("the native SDK kit is installed with the CLI (NuGet, Composer, Python wheels)", [/\.nupkg$/, /pso-laravel-0\.3\.0\.zip$/, /pso_sdk-0\.3\.0-py3-none-any\.whl$/].every((re) => kitFiles.some((f) => re.test(f))), kitFiles.slice(0, 12).join(", "));
  check("the toolchain definitions are installed with the CLI", existsSync(join(cli, "toolchains")));
  const pkgJson = JSON.parse(readFileSync(join(cli, "package.json"), "utf8"));
  const stale = Object.entries(pkgJson.dependencies ?? {}).filter(([n, v]) => n.startsWith("@pso/") && v !== toNum);
  check(`the installed CLI is ${toNum} and depends on no other @pso version`, pkgJson.version === toNum && stale.length === 0, JSON.stringify(stale));

  // the 0.3.0 commands work on the rc.8 workspace
  r = term(ws, "validate"); check("pso validate on the existing workspace", r.status === 0, r.out.slice(-400));
  r = term(ws, "create", "service", "billing", "--runtime", "dotnet", "--dry-run"); check("after the update: create service --runtime dotnet (dry run)", r.status === 0, r.out.slice(-300));
  r = term(ws, "create", "fei", "backoffice", "--framework", "angular", "--dry-run"); check("after the update: create fei --framework angular (dry run)", r.status === 0, r.out.slice(-300));
  r = term(ws, "doctor"); check("after the update: pso doctor lists the native toolchains", r.status === 0 && /dotnet|django|laravel/.test(r.out), r.out.slice(-400));
  if (toNum !== "0.3.0") { r = term(ws, "create", "orchestrator", "backoffice", "--dry-run"); check("after the update: a second orchestrator (dry run)", r.status === 0, r.out.slice(-300)); }
  check("the dry runs changed nothing in the workspace", treeHash(ws) === wsBefore);

  // integrity and repair of a 0.3.0 file
  const victim = join(cli, "package.json"); const original = readFileSync(victim);
  writeFileSync(victim, original.toString().replace(`"${toNum}"`, '"9.9.8"'));
  check("damage to a file of the new release is detected", term(work, "integrity", "check", "--full", "--root", ext).status !== 0);
  r = term(work, "repair", "--full", "--root", ext); check("repair --full restores it", r.status === 0 && readFileSync(victim).equals(original), r.out.slice(-400));

  // explicit rollback to a selected installed version, and forward
  r = term(work, "update", "rollback", "--to", to, "--root", ext); check("rollback to the active version is refused (ALREADY_ACTIVE)", r.status !== 0 && /ALREADY_ACTIVE|already active/i.test(r.out), r.out.slice(-300));
  r = term(work, "update", "rollback", "--to", "9.9.9", "--root", ext); check("rollback to a version that is not installed is refused (NOT_INSTALLED)", r.status !== 0 && /NOT_INSTALLED|not installed/i.test(r.out), r.out.slice(-300));
  r = term(work, "update", "rollback", "--to", fromLabel, "--root", ext);
  check(`pso update rollback --to ${fromLabel}`, r.status === 0 && state().current === fromLabel, r.out.slice(-300));
  r = term(work, "--version"); check(`the CLI reports ${fromNum} after the rollback`, r.status === 0 && r.stdout.trim() === fromNum, r.out);
  r = term(work, "integrity", "check", "--root", ext); check("integrity check after the rollback", r.status === 0, r.out.slice(-300));
  // rc.8 has no --to: its plain rollback returns to the previous version, which is 0.3.0
  r = term(work, "update", "rollback", "--root", ext); check(`the starting release's update rollback returns forward to ${to}`, r.status === 0 && state().current === to, r.out.slice(-300));
  r = term(work, "--version"); check(`the CLI reports ${toNum} again`, r.status === 0 && r.stdout.trim() === toNum, r.out);
  check("the user workspace survived every step unchanged", treeHash(ws) === wsBefore);
  check("validation ran to completion", true);
} catch (e) { check("validation ran to completion", false, e.stack ?? e.message); }
finally {
  const ev = flag("evidence");
  if (ev) { mkdirSync(ev, { recursive: true }); writeFileSync(join(ev, "upgrade-030.json"), JSON.stringify({ at: new Date().toISOString(), from: basename(fromZip), package: basename(pkg), to, results }, null, 2) + "\n"); }
  try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* temp */ }
}
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
