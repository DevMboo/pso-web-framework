// Report exports (JSON, JUnit XML, standalone HTML) and the local run history (.infra/work/testing in the workspace). Everything that came from
// test output was redacted by the normalizer; HTML and XML escape it again, so test output can never become markup or script.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureWorkDir, workPath } from "@pso/infra";
import { DIAGNOSTIC_CODES, type TestReport } from "./report.ts";
import { escapeXml } from "./xml.ts";

export function toJUnit(r: TestReport): string {
  const lines = [`<?xml version="1.0" encoding="UTF-8"?>`, `<testsuites name="${escapeXml(r.workspace)}" tests="${r.counts.total}" failures="${r.counts.failed}" skipped="${r.counts.skipped + r.counts.incomplete}" time="${(r.durationMs / 1000).toFixed(3)}" timestamp="${r.startedAt}">`];
  for (const p of r.projects) {
    for (const s of p.suites) {
      const fails = s.tests.filter((t) => t.status === "failed").length, skips = s.tests.filter((t) => t.status === "skipped" || t.status === "incomplete" || t.status === "cancelled").length;
      lines.push(`  <testsuite name="${escapeXml(`${p.project}/${p.category}/${s.name}`)}" tests="${s.tests.length}" failures="${fails}" skipped="${skips}"${s.file ? ` file="${escapeXml(s.file)}"` : ""}>`);
      for (const t of s.tests) {
        const attrs = `name="${escapeXml(t.name)}" classname="${escapeXml(`${p.project}.${s.name}`)}"${t.durationMs !== undefined ? ` time="${(t.durationMs / 1000).toFixed(3)}"` : ""}${t.diagnostic?.location ? ` file="${escapeXml(t.diagnostic.location.file)}"${t.diagnostic.location.line ? ` line="${t.diagnostic.location.line}"` : ""}` : ""}`;
        if (t.status === "passed") { lines.push(`    <testcase ${attrs}/>`); continue; }
        lines.push(`    <testcase ${attrs}>`);
        if (t.status === "failed" && t.diagnostic) {
          const d = t.diagnostic, el = d.code === "PSO_TEST_ASSERTION_FAILED" ? "failure" : "error";
          const body = [d.message, d.expected !== undefined ? `Expected: ${d.expected}` : "", d.actual !== undefined ? `Actual: ${d.actual}` : "", ...(d.differences ?? []).map((x) => `${x.path}: expected ${x.expected ?? "(absent)"}, actual ${x.actual ?? "(absent)"}`), d.stack ?? ""].filter(Boolean).join("\n");
          lines.push(`      <${el} message="${escapeXml(`${d.code}: ${d.message.split("\n")[0]}`)}" type="${escapeXml(d.exception?.type ?? d.code)}">${escapeXml(body)}</${el}>`);
        } else lines.push(`      <skipped message="${escapeXml(t.status)}${t.output ? `: ${escapeXml(t.output.split("\n")[0] ?? "")}` : ""}"/>`);
        lines.push(`    </testcase>`);
      }
      lines.push(`  </testsuite>`);
    }
    if (p.errors.length) {
      lines.push(`  <testsuite name="${escapeXml(`${p.project}/${p.category}/(runner)`)}" tests="${p.errors.length}" errors="${p.errors.length}">`);
      for (const e of p.errors) lines.push(`    <testcase name="${escapeXml(e.code)}" classname="${escapeXml(`${p.project}.runner`)}"><error message="${escapeXml(e.message)}" type="${escapeXml(e.code)}">${escapeXml([e.message, e.hint ?? "", e.stack ?? ""].filter(Boolean).join("\n"))}</error></testcase>`);
      lines.push(`  </testsuite>`);
    }
  }
  lines.push(`</testsuites>`, "");
  return lines.join("\n");
}

const esc = (s: unknown): string => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** A standalone HTML report: no script, no external resource, a strict CSP of its own; every value escaped. */
export function toHtml(r: TestReport): string {
  const rows: string[] = [];
  for (const p of r.projects) {
    rows.push(`<section><h2>${esc(p.project)} <small>${esc(p.framework)} &middot; ${esc(p.category)} &middot; <b class="s-${esc(p.status)}">${esc(p.status)}</b></small></h2>`);
    rows.push(`<p class="muted">${p.counts.passed}/${p.counts.total} passed, ${p.counts.failed} failed, ${p.counts.skipped} skipped, ${p.counts.incomplete} incomplete &middot; ${(p.durationMs / 1000).toFixed(2)} s &middot; runner ${esc(p.runner.name)}</p>`);
    for (const e of p.errors) rows.push(`<div class="diag"><b>${esc(e.code)}</b> ${esc(e.message)}${e.hint ? `<p>${esc(e.hint)}</p>` : ""}${e.stack ? `<details><summary>Original output</summary><pre>${esc(e.stack)}</pre></details>` : ""}</div>`);
    for (const s of p.suites) {
      rows.push(`<details${s.tests.some((t) => t.status === "failed") ? " open" : ""}><summary>${esc(s.name)} (${s.tests.filter((t) => t.status === "passed").length}/${s.tests.length})</summary><ul>`);
      for (const t of s.tests) {
        rows.push(`<li><b class="s-${esc(t.status)}">${esc(t.status)}</b> ${esc(t.name)}${t.durationMs !== undefined ? ` <span class="muted">${t.durationMs} ms</span>` : ""}`);
        const d = t.diagnostic;
        if (d) {
          rows.push(`<div class="diag"><b>${esc(d.code)}</b> <span class="muted">${esc(DIAGNOSTIC_CODES[d.code] ?? "")}</span>${d.location ? `<p>${esc(d.location.file)}${d.location.line ? `:${d.location.line}` : ""}</p>` : ""}`);
          if (d.differences?.length) rows.push(`<table><tr><th>Path</th><th>Expected</th><th>Actual</th></tr>${d.differences.map((x) => `<tr><td>${esc(x.path)}</td><td>${esc(x.expected ?? "(absent)")}</td><td>${esc(x.actual ?? "(absent)")}</td></tr>`).join("")}</table>`);
          else if (d.expected !== undefined || d.actual !== undefined) rows.push(`<table><tr><th>Expected</th><th>Actual</th></tr><tr><td>${esc(d.expected ?? "")}</td><td>${esc(d.actual ?? "")}</td></tr></table>`);
          rows.push(`<pre>${esc(d.message)}</pre>${d.stack ? `<details><summary>Original stack trace</summary><pre>${esc(d.stack)}</pre></details>` : ""}</div>`);
        }
        rows.push(`</li>`);
      }
      rows.push(`</ul></details>`);
    }
    if (p.coverage) rows.push("files" in p.coverage ? `<p>Coverage (${esc(p.coverage.format)}): lines ${p.coverage.lines ? `${p.coverage.lines.percent}%` : "unavailable"}, branches ${p.coverage.branches ? `${p.coverage.branches.percent}%` : "unavailable"}</p>` : `<p>Coverage unavailable: ${esc(p.coverage.reason)}</p>`);
    rows.push(`</section>`);
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><meta name="viewport" content="width=device-width,initial-scale=1"><title>PSO test report ${esc(r.id)}</title>
<style>body{font:14px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:1100px;padding:0 1rem;color:#1d2433}h1{font-size:1.4rem}h2{font-size:1.1rem;border-top:1px solid #dde;padding-top:1rem}small,.muted{color:#667}pre{white-space:pre-wrap;background:#f5f6f8;padding:.5rem;border-radius:4px;overflow:auto;max-height:24rem}table{border-collapse:collapse;margin:.5rem 0}td,th{border:1px solid #dde;padding:.2rem .5rem;text-align:left;font-family:ui-monospace,monospace}.diag{border-left:3px solid #c33;padding:.25rem .75rem;margin:.5rem 0}.s-passed{color:#17803d}.s-failed,.s-error{color:#c33}.s-skipped,.s-incomplete,.s-cancelled,.s-no-tests{color:#a66a00}</style></head>
<body><h1>PSO test report <small>${esc(r.workspace)} &middot; ${esc(r.startedAt)}</small></h1><p><b class="s-${esc(r.status)}">${esc(r.status.toUpperCase())}</b> &middot; ${r.counts.total} tests: ${r.counts.passed} passed, ${r.counts.failed} failed, ${r.counts.skipped} skipped, ${r.counts.incomplete} incomplete, ${r.counts.cancelled} cancelled &middot; ${(r.durationMs / 1000).toFixed(2)} s</p>${rows.join("\n")}</body></html>
`;
}

// ------------------------------------------------------------------------------------------------ retention (0.3.1)
/** Exported reports PSO keeps in .infra/work/testing/reports (a report written with --out is never touched). */
export const REPORT_RETAIN = 30;
/** Raw runner results kept per project in <project>/.pso/test-results (the parsed reports are in the run history). */
export const PROJECT_RESULTS_RETAIN = 10;
/**
 * Keeps the newest `keep` entries of `dir` whose names match `pattern` (names start with a UTC timestamp, so they sort by age) and
 * removes the rest. `protect` is never removed. Entries that do not match (a file someone put there) are left alone.
 */
export function pruneNewest(dir: string, keep: number, pattern: RegExp, protect?: string): string[] {
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).filter((n) => pattern.test(n) && n !== protect).sort().reverse();
  const removed = names.slice(Math.max(0, keep));
  for (const n of removed) rmSync(join(dir, n), { recursive: true, force: true });
  return removed;
}

// ------------------------------------------------------------------------------------------------ history
export const historyDir = (root: string): string => workPath(root, "testing", "runs");

/** Saves the report (atomically) and keeps the newest `retain` runs. */
export function saveRun(root: string, r: TestReport, retain = 50): string {
  const dir = ensureWorkDir(root, "testing", "runs");
  const file = join(dir, `${r.id}.json`), tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(r)); renameSync(tmp, file);
  const all = listRunIds(root);
  for (const old of all.slice(retain)) rmSync(join(dir, `${old}.json`), { force: true });
  return file;
}

/** Run ids, newest first (ids start with a UTC timestamp). Only files PSO wrote are considered. */
export function listRunIds(root: string): string[] {
  const dir = historyDir(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /^\d{14}-[0-9a-f]{8}\.json$/.test(f)).map((f) => f.slice(0, -5)).sort().reverse();
}

export function loadRun(root: string, id: string): TestReport | undefined {
  if (!/^\d{14}-[0-9a-f]{8}$/.test(id)) return undefined; // never a path
  const f = join(historyDir(root), `${id}.json`);
  if (!existsSync(f)) return undefined;
  try { const r = JSON.parse(readFileSync(f, "utf8")) as TestReport; return r.schema === "pso.test-report/1" ? r : undefined; } catch { return undefined; }
}

export function clearHistory(root: string): number {
  const ids = listRunIds(root);
  for (const id of ids) rmSync(join(historyDir(root), `${id}.json`), { force: true });
  return ids.length;
}

/** The failed tests of the newest run that has any, per project (for --failed). */
export function lastFailed(root: string): { runId: string; tests: Map<string, Array<{ suite: string; name: string; file?: string }>> } | undefined {
  for (const id of listRunIds(root)) {
    const r = loadRun(root, id);
    if (!r) continue;
    const m = new Map<string, Array<{ suite: string; name: string; file?: string }>>();
    for (const p of r.projects) for (const s of p.suites) for (const t of s.tests) if (t.status === "failed") { const l = m.get(p.project) ?? []; l.push({ suite: t.suite, name: t.name, ...(t.file ?? s.file ? { file: (t.file ?? s.file)! } : {}) }); m.set(p.project, l); }
    if (m.size) return { runId: id, tests: m };
  }
  return undefined;
}
