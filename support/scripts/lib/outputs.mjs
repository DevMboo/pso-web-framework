// The single place that decides where the framework repository writes generated artifacts. Every build, packaging, validation and
// reporting script resolves its default output directory here instead of hard-coding a path.
//
//   outputs/
//     distribution/   release artifacts by version and channel (npm/, maven/, psd/<label>/, <version>/...): retained
//     publication/    publication staging (release stages, docs site build, source snapshot repository): retained
//     snapshots/      recoverable baselines of the working copy (tar): retained
//     builds/         generated build tools and intermediates (psd-tools/, ...): regenerable
//     evidence/       historical internal assessments not referenced by the documentation: retained
//     reports/        machine-generated reports of a run (JSON, HTML): retained until cleaned
//     coverage/       collected coverage reports: regenerable
//     logs/           logs of long runs: regenerable
//     temp/           per-run scratch directories (outputs/temp/<kind>-<time>-<pid>): always safe to delete
//
// Native compiler outputs (Maven target/, .NET bin/obj, dist/, .venv) stay where their tools need them; evidence referenced by the
// documentation stays in support/docs/implementation/evidence/. PSO_OUTPUTS_DIR relocates the whole tree (CI, a second checkout on one machine).
import { mkdirSync, rmSync, existsSync, readdirSync, lstatSync } from "node:fs";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const OUTPUTS = resolve(process.env.PSO_OUTPUTS_DIR ?? join(REPO, "outputs"));
export const KINDS = ["distribution", "publication", "snapshots", "builds", "evidence", "reports", "coverage", "logs", "temp"];
/** Kinds whose content is regenerable and may be removed by `node support/scripts/outputs.mjs clean`. */
export const REGENERABLE = ["builds", "coverage", "logs", "temp"];

/** outputs/<kind>/<...parts> (not created). */
export function outputPath(kind, ...parts) {
  if (!KINDS.includes(kind)) throw new Error(`unknown output kind "${kind}" (one of ${KINDS.join(", ")})`);
  return join(OUTPUTS, kind, ...parts);
}

/** outputs/<kind>/<...parts>, created. */
export function outputDir(kind, ...parts) { const d = outputPath(kind, ...parts); mkdirSync(d, { recursive: true }); return d; }

/** A scratch directory unique to this run (concurrent runs never collide): outputs/temp/<label>-<yyyymmddhhmmss>-<pid>-<n>. */
let seq = 0;
export function runDir(label = "run") {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return outputDir("temp", `${label.replace(/[^\w.-]+/g, "-")}-${stamp}-${process.pid}-${++seq}`);
}

/** True when `p` is inside outputs/ (cleanup never touches anything else). */
export function isOutput(p) { const r = relative(OUTPUTS, resolve(p)); return r !== "" && !r.startsWith("..") && !isAbsolute(r); }

/** Removes regenerable outputs only (or one kind). Retained kinds are never removed by this function. */
export function clean(kinds = REGENERABLE) {
  const removed = [];
  for (const k of kinds) {
    if (!REGENERABLE.includes(k)) throw new Error(`outputs/${k} holds retained artifacts and is never cleaned automatically`);
    const d = outputPath(k);
    if (!existsSync(d)) continue;
    for (const e of readdirSync(d)) { const f = join(d, e); if (isOutput(f)) { rmSync(f, { recursive: true, force: true }); removed.push(relative(REPO, f)); } }
  }
  return removed;
}

/** Size and entry count per kind (for `node support/scripts/outputs.mjs status`). */
export function status() {
  // lstat: a link is counted as itself and never followed (a dangling link inside a kept build must not stop the report)
  const size = (p) => { let st; try { st = lstatSync(p); } catch { return 0; } if (!st.isDirectory()) return st.size; let n = 0; for (const e of readdirSync(p)) n += size(join(p, e)); return n; };
  return KINDS.map((k) => { const d = outputPath(k); return existsSync(d) ? { kind: k, entries: readdirSync(d).length, bytes: size(d), regenerable: REGENERABLE.includes(k) } : { kind: k, entries: 0, bytes: 0, regenerable: REGENERABLE.includes(k) }; });
}
