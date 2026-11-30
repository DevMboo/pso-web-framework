// The terminal presentation of a canonical report. Readable without colour, safe for non-interactive terminals, no emoji; test failures and
// runner failures are shown separately; stack traces only with --verbose.
import { DIAGNOSTIC_CODES, TESTING_VERSION, type Diagnostic, type ProjectResult, type TestReport } from "./report.ts";

export interface RenderOptions { color: boolean; verbose: boolean; cwdCommand?: (p: ProjectResult) => string }

const CATEGORY_LABEL: Record<string, string> = { unit: "Unit", contract: "Contract", integration: "Integration", e2e: "End-to-end" };

export function useColor(stream: NodeJS.WriteStream = process.stdout): boolean {
  if (process.env["NO_COLOR"] !== undefined) return false;
  if (process.env["FORCE_COLOR"] && process.env["FORCE_COLOR"] !== "0") return true;
  return !!stream.isTTY && process.env["TERM"] !== "dumb";
}

const fmtMs = (ms: number): string => (ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);
const indent = (s: string, n = 2): string => s.split("\n").map((l) => `${" ".repeat(n)}${l}`).join("\n");

/** "Class.method" for class-named suites (Java, .NET, PHP), "file > test" for file-named ones (node:test, pytest). */
const caseLabel = (t: { suite: string; name: string }): string => (/[\\/]|\.(tsx?|jsx?|py|php)$/.test(t.suite) ? `${t.suite} > ${t.name}` : `${t.suite}.${t.name}`);

export function renderReport(r: TestReport, o: RenderOptions): string {
  const c = (code: string, s: string) => (o.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const green = (s: string) => c("32", s), red = (s: string) => c("31", s), yellow = (s: string) => c("33", s), dim = (s: string) => c("2", s), bold = (s: string) => c("1", s), cyan = (s: string) => c("36", s);
  const tag = (status: string): string => {
    const t = status === "passed" ? "PASS " : status === "failed" ? "FAIL " : status === "skipped" ? "SKIP " : status === "incomplete" ? "TODO " : status === "cancelled" ? "STOP " : status === "no-tests" ? "NONE " : "ERROR";
    return status === "passed" ? green(t) : status === "failed" || status === "error" ? red(t) : yellow(t);
  };
  const out: string[] = [bold(`PSO Testing ${TESTING_VERSION}`), ""];
  const diag = (d: Diagnostic, title?: string): void => {
    out.push(red(bold(d.code)) + dim(`  ${DIAGNOSTIC_CODES[d.code] ?? ""}`));
    out.push("");
    if (title) out.push("Test:", indent(title), "");
    if (d.location) out.push("Location:", indent(`${d.location.file}${d.location.line ? `:${d.location.line}${d.location.column ? `:${d.location.column}` : ""}` : ""}`), "");
    if (d.differences?.length) {
      for (const x of d.differences.slice(0, o.verbose ? 50 : 8)) {
        out.push(`Path: ${cyan(x.path)}${x.kind === "missing" ? dim("  (missing in actual)") : x.kind === "unexpected" ? dim("  (not expected)") : x.kind === "type" ? dim("  (different type)") : ""}`);
        if (x.expected !== undefined) out.push(`  Expected: ${green(x.expected)}`);
        if (x.actual !== undefined) out.push(`  Actual:   ${red(x.actual)}`);
      }
      if (d.differences.length > (o.verbose ? 50 : 8)) out.push(dim(`  ... ${d.differences.length - (o.verbose ? 50 : 8)} more differences (--verbose, or the JSON report)`));
      out.push("");
    } else if (d.expected !== undefined || d.actual !== undefined) {
      if (d.expected !== undefined) out.push("Expected:", indent(green(d.expected)));
      if (d.actual !== undefined) out.push("Actual:", indent(red(d.actual)));
      out.push("");
    }
    const msg = d.message.trim();
    if (msg) out.push("Details:", indent(o.verbose ? msg : msg.split("\n").slice(0, 6).join("\n")), "");
    if (d.exception?.type && d.code !== "PSO_TEST_ASSERTION_FAILED") out.push(`Exception: ${d.exception.type}`, "");
    if (d.hint) out.push(`Hint: ${d.hint}`, "");
    if (d.unavailable?.length) out.push(dim(`Not reported by the runner: ${d.unavailable.join(", ")}`), "");
    if (o.verbose && d.stack) out.push("Original output:", indent(dim(d.stack)), "");
    else if (d.stack) out.push(dim("(original stack trace: --verbose)"), "");
  };
  for (const p of r.projects) {
    out.push(`Project:  ${bold(p.project)}`, `Runtime:  ${p.framework}`, `Category: ${CATEGORY_LABEL[p.category] ?? p.category}`, dim(`Runner:   ${p.runner.name}${p.runner.toolchain === "docker" ? ` in ${p.runner.image}` : ""}`), "");
    const width = Math.min(60, Math.max(10, ...p.suites.map((s) => s.name.length)));
    for (const s of p.suites) {
      const passed = s.tests.filter((t) => t.status === "passed").length, failed = s.tests.filter((t) => t.status === "failed").length;
      const st = failed ? "failed" : s.tests.every((t) => t.status === "skipped") ? "skipped" : s.tests.some((t) => t.status === "incomplete") && !passed ? "incomplete" : "passed";
      out.push(`${tag(st)} ${s.name.padEnd(width)} ${String(passed).padStart(4)}/${s.tests.length}`);
      if (o.verbose) for (const t of s.tests) out.push(`       ${tag(t.status)} ${t.name}${t.durationMs !== undefined ? dim(` ${fmtMs(t.durationMs)}`) : ""}`);
    }
    if (p.suites.length) out.push("");
    for (const s of p.suites) for (const t of s.tests) if (t.status === "failed" && t.diagnostic) diag(t.diagnostic, caseLabel(t));
    const incomplete = p.suites.flatMap((s) => s.tests.filter((t) => t.status === "incomplete"));
    if (incomplete.length) { out.push(yellow(`${incomplete.length} incomplete (pending) test(s), not counted as passed:`)); for (const t of incomplete.slice(0, 10)) out.push(`  ${caseLabel(t)}${t.output ? dim(`  ${t.output.split("\n")[0]}`) : ""}`); out.push(""); }
    if (p.errors.length) { out.push(red(bold(p.status === "cancelled" ? "Execution cancelled" : "Runner or project failure (not a test result)"))); out.push(""); for (const e of p.errors) diag(e); }
    if (p.coverage) {
      if ("files" in p.coverage) {
        const cv = p.coverage;
        out.push(`Coverage (${cv.format}): lines ${cv.lines ? `${cv.lines.percent}% (${cv.lines.covered}/${cv.lines.total})` : "unavailable"}, branches ${cv.branches ? `${cv.branches.percent}% (${cv.branches.covered}/${cv.branches.total})` : "unavailable"}${cv.threshold ? (cv.threshold.met ? green("  threshold met") : red("  BELOW THRESHOLD")) : ""}`);
        if (o.verbose) for (const f of cv.files.slice(0, 50)) out.push(dim(`  ${f.file}: ${f.lines ? `${f.lines.percent}%` : "-"}${f.uncoveredLines?.length ? ` uncovered ${f.uncoveredLines.slice(0, 12).join(",")}${f.uncoveredLines.length > 12 ? ",..." : ""}` : ""}`));
      } else out.push(yellow(`Coverage unavailable: ${p.coverage.reason}`));
      out.push("");
    }
    if (o.cwdCommand && (p.status === "failed" || p.status === "error")) out.push(dim(`Reproduce: ${o.cwdCommand(p)}`), dim(`Native:    (cd ${p.project} && ${p.runner.command})`), "");
  }
  const k = r.counts;
  out.push("Results:", `  Total:      ${String(k.total).padStart(4)}`, `  Passed:     ${green(String(k.passed).padStart(4))}`, `  Failed:     ${(k.failed ? red : (s: string) => s)(String(k.failed).padStart(4))}`,
    `  Skipped:    ${String(k.skipped).padStart(4)}`, `  Incomplete: ${String(k.incomplete).padStart(4)}`, `  Cancelled:  ${String(k.cancelled).padStart(4)}`, "");
  // A runner or project failure is an error the developer must fix; an empty selection is reported by the status itself.
  const errs = r.projects.filter((p) => p.errors.some((e) => e.code !== "PSO_TEST_NO_TESTS_FOUND")).length;
  // Nothing failed but nothing passed either (every test selected is pending): exit code 0, but never shown as a plain PASSED.
  const label = r.status === "passed" ? (k.passed === 0 && k.incomplete > 0 ? yellow(`NOTHING FAILED, NOTHING PASSED  (${k.incomplete} incomplete)`) : green("PASSED"))
    : r.status === "no-tests" ? yellow("NO TESTS RAN") : red(r.status.toUpperCase());
  out.push(`Status:   ${label}${errs ? red(`  (${errs} project run(s) with runner or project failures)`) : ""}`);
  out.push(`Duration: ${fmtMs(r.durationMs)}`, dim(`Run id:   ${r.id}`));
  return out.join("\n");
}
