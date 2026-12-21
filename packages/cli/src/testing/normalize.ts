// From the structured reports native runners write to the canonical PSO results. JUnit XML is the common format (Surefire, pytest,
// PHPUnit, node:test, the .NET JUnit logger); TRX is read for .NET. Each failure becomes a Diagnostic: the PSO assertion payload when the
// test used a PSO assertion, else what the runner's structure says, else the runner's own message, marked as such. Nothing is invented.
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { decodePsoDiff, redact, bound, stripPsoDiff } from "./diff.ts";
import { testId, type CaseStatus, type Diagnostic, type DiagnosticCode, type Location, type SuiteResult, type TestCaseResult } from "./report.ts";
import { descendants, kid, local, parseXml, textOf, type XmlNode } from "./xml.ts";

export interface NormalizeContext { project: string; projectDir: string; containerDir?: string; runtime: string }

const ASSERTION_TYPE = /assert|comparisonfailure|expectationfailed|equalexception|xunitexception|trueexception|falseexception|notnullexception|nullexception|containsexception|throwsexception|psoassertion|multipleFailures/i;
const SETUP_HINT = /failed on setup|error at setup|beforeeach|beforeall|setup\(\)|setUpBeforeClass|fixture|\bsetUp\b|@Before|constructor/i;
const TIMEOUT_TYPE = /timeout|timedout|TimeoutException|exceeded the timeout/i;
const COMPILE_HINT = /compilation (error|failure)|cannot find symbol|error CS\d{4}|SyntaxError|ParseError|ImportError while importing|ModuleNotFoundError|ERR_MODULE_NOT_FOUND/i;

/** Native `expected / actual` text formats, per runner family. Values found this way are reported as source "runner-text". */
const NATIVE_PATTERNS: Array<{ re: RegExp }> = [
  { re: /expected:\s*<([\s\S]*?)>\s*but was:\s*<([\s\S]*?)>/i },                     // JUnit 4/5
  { re: /expected:\s*([^\n]+?)\s*\n\s*but was:\s*([^\n]+)/i },                        // AssertJ
  { re: /Expecting actual:\s*\n?\s*([^\n]+)\s*\n\s*to (?:be equal to|contain)[^\n]*:\s*\n?\s*([^\n]+)/i, },
  { re: /Expected:\s*([^\n]+)\n\s*Actual:\s*([^\n]+)/ },                              // xUnit
  { re: /Failed asserting that (.+?) (?:matches expected|is identical to|is equal to) (.+?)\.?$/m }, // PHPUnit
  { re: /assert\s+(.+?)\s*==\s*(.+?)\s*$/m },                                          // pytest assertion rewriting (actual == expected)
  { re: /assertion `left == right` failed[^\n]*\n\s*left:\s*([^\n]*)\n\s*right:\s*([^\n]*)/ },   // Rust assert_eq!(actual, expected)
];

function nativeExpectedActual(text: string): { expected?: string; actual?: string } {
  for (const [i, p] of NATIVE_PATTERNS.entries()) {
    const m = p.re.exec(text);
    if (!m) continue;
    const a = m[1]!.trim(), b = m[2]!.trim();
    if (i === 2) return { actual: a, expected: b }; // AssertJ "Expecting actual: X to be equal to: Y"
    if (i === 4) return { actual: a, expected: b }; // PHPUnit "Failed asserting that <actual> ... <expected>"
    if (i === 5) return { actual: a, expected: b }; // pytest "assert <actual> == <expected>" (the convention in generated tests)
    if (i === 6) return { actual: a, expected: b }; // Rust assert_eq!(left = actual, right = expected), the convention of the Rust docs
    return { expected: a, actual: b };
  }
  return {};
}

/** The first stack frame inside the project's own files (container paths mapped back), only when the file exists inside the project. */
export function locate(stack: string, ctx: NormalizeContext, suiteFile?: string): Location | undefined {
  const root = (() => { try { return realpathSync(ctx.projectDir); } catch { return resolve(ctx.projectDir); } })();
  const inside = (p: string): string | undefined => {
    let abs = p.replace(/^file:\/\/\/?/, "").replace(/^\/([A-Za-z]:)/, "$1");
    if (ctx.containerDir && (abs === ctx.containerDir || abs.startsWith(`${ctx.containerDir}/`))) abs = join(root, abs.slice(ctx.containerDir.length + 1));
    if (!isAbsolute(abs)) abs = join(root, abs);
    try {
      const real = realpathSync(abs);
      const rel = relative(root, real);
      if (!rel || rel.startsWith("..") || isAbsolute(rel) || !statSync(real).isFile()) return undefined;
      if (rel.split(sep).some((s) => s === "node_modules" || s === "vendor" || s === ".venv" || s === "site-packages")) return undefined;
      return rel.split(sep).join("/");
    } catch { return undefined; }
  };
  const frames: Array<{ file: string; line: number; column?: number }> = [];
  const push = (file: string, line: string, col?: string) => frames.push({ file, line: Number(line), ...(col ? { column: Number(col) } : {}) });
  for (const m of stack.matchAll(/((?:file:\/\/)?(?:[A-Za-z]:)?[^\s():'"]*\.(?:ts|tsx|mts|js|mjs|vue))[:](\d+)(?::(\d+))?/g)) push(m[1]!, m[2]!, m[3]);  // Node
  for (const m of stack.matchAll(/ in ((?:[A-Za-z]:)?[^\s:]+\.cs):line (\d+)/g)) push(m[1]!, m[2]!);                                            // .NET
  for (const m of stack.matchAll(/((?:[A-Za-z]:)?[^\s:()'"]+\.php)[:(](\d+)\)?/g)) push(m[1]!, m[2]!);                                            // PHP
  for (const m of stack.matchAll(/^((?:[A-Za-z]:)?[^\s:]+\.py):(\d+):/gm)) push(m[1]!, m[2]!);                                                      // pytest
  for (const m of stack.matchAll(/File "([^"]+\.py)", line (\d+)/g)) push(m[1]!, m[2]!);                                                         // Python traceback
  for (const m of stack.matchAll(/panicked at ((?:[A-Za-z]:)?[^\s:]+\.rs):(\d+):(\d+)/g)) push(m[1]!.replace(/\\/g, "/"), m[2]!, m[3]);        // Rust panic
  for (const f of frames) { const rel = inside(f.file); if (rel) return { file: rel, line: f.line, ...(f.column ? { column: f.column } : {}) }; }
  // Java frames name the class file only: resolve it under the test (then main) sources, never outside the project
  for (const m of stack.matchAll(/at ([\w$.]+)\.[\w$<>]+\(([\w$]+\.(?:java|kt)):(\d+)\)/g)) {
    const pkgPath = m[1]!.split(".").slice(0, -1).join("/").replace(/\$.*$/, "");
    for (const base of ["src/test/java", "src/test/kotlin", "src/main/java"]) {
      const rel = inside(join(base, pkgPath, m[2]!));
      if (rel) return { file: rel, line: Number(m[3]) };
    }
  }
  if (suiteFile) { const rel = inside(suiteFile); if (rel) return { file: rel }; }
  return undefined;
}

export function diagnose(kind: "failure" | "error", typeAttr: string | undefined, rawMessage: string, stack: string, ctx: NormalizeContext, suiteFile?: string): Diagnostic {
  // xunit.v3's JUnit report writes the line breaks of a message as the two characters "\n": restored so Expected/Actual are found
  const message = ctx.runtime === "dotnet" && !rawMessage.includes("\n") && rawMessage.includes("\\n") ? rawMessage.replace(/\\r\\n|\\n/g, "\n") : rawMessage;
  // runners that give no type attribute (pytest) start the message with it: "KeyError: 'sku'", "AssertionError: ..."
  const type = typeAttr || /^([A-Za-z_][\w.]*(?:Error|Exception|Exit|Interrupt|Failure))\b:?/.exec(message.trim())?.[1];
  const full = `${message}\n${stack}`;
  const pso = decodePsoDiff(full);
  const cleanMsg = bound(stripPsoDiff(message || (stack.split("\n")[0] ?? "")), 2000);
  let code: DiagnosticCode;
  if (pso?.code) code = pso.code as DiagnosticCode;
  else if (TIMEOUT_TYPE.test(type ?? "") || /timed? ?out after|exceeded the timeout|test timed out/i.test(message)) code = "PSO_TEST_TIMEOUT";
  else if (COMPILE_HINT.test(full) && kind === "error") code = "PSO_TEST_COMPILATION_FAILED";
  else if (pso || ASSERTION_TYPE.test(type ?? "") || (kind === "failure" && !type)) code = "PSO_TEST_ASSERTION_FAILED";
  else if (kind === "error" && SETUP_HINT.test(full)) code = "PSO_TEST_SETUP_FAILED";
  else code = kind === "failure" && /AssertionError/.test(full) ? "PSO_TEST_ASSERTION_FAILED" : "PSO_TEST_UNEXPECTED_EXCEPTION";
  const location = locate(stack || message, ctx, suiteFile);
  const unavailable: string[] = [];
  const d: Diagnostic = { code, message: cleanMsg || (type ?? "the runner gave no message"), source: pso ? "pso-assertion" : "runner-structured" };
  if (pso) {
    if (pso.expected !== undefined) d.expected = pso.expected;
    if (pso.actual !== undefined) d.actual = pso.actual;
    if (pso.differences?.length) d.differences = pso.differences;
    if (pso.message) d.message = pso.message;
  } else if (code === "PSO_TEST_ASSERTION_FAILED") {
    const ea = nativeExpectedActual(full);
    if (ea.expected !== undefined) { d.expected = redact(ea.expected).slice(0, 2000); d.actual = redact(ea.actual ?? "").slice(0, 2000); d.source = "runner-text"; }
    else unavailable.push("expected", "actual");
  }
  if (type) d.exception = { type, ...(message ? { message: cleanMsg } : {}) };
  if (stack) d.stack = bound(stack, 12_000);
  if (location) d.location = location; else unavailable.push("location");
  if (location && location.line === undefined) unavailable.push("line");
  if (unavailable.length) d.unavailable = unavailable;
  return d;
}

const num = (s: string | undefined): number | undefined => { const n = Number(s); return s !== undefined && Number.isFinite(n) ? n : undefined; };
const secondsToMs = (s: string | undefined): number | undefined => { const n = num(s); return n === undefined ? undefined : Math.round(n * 1000); };

/** JUnit XML (any flavour: <testsuites>/<testsuite>/<testcase>, nested suites, pytest/PHPUnit/Surefire/node:test). */
export function fromJUnit(xml: string, ctx: NormalizeContext): SuiteResult[] {
  const doc = parseXml(xml);
  const suites = new Map<string, SuiteResult>();
  const visit = (n: XmlNode, parentSuite?: XmlNode) => {
    for (const c of n.children) {
      if (local(c) === "testsuite") visit(c, c);
      else if (local(c) === "testcase") addCase(c, parentSuite);
      else if (local(c) === "testsuites") visit(c, parentSuite);
    }
  };
  const addCase = (tc: XmlNode, suite?: XmlNode) => {
    const suiteName = tc.attrs["classname"] || suite?.attrs["name"] || "tests";
    const file = tc.attrs["file"] ?? suite?.attrs["file"];
    // xunit.v3 names a case by its fully qualified method ("Ns.Class.Method"): the suite already says the class
    const raw = tc.attrs["name"] ?? "(unnamed)";
    const name = raw.startsWith(`${suiteName}.`) && raw.length > suiteName.length + 1 ? raw.slice(suiteName.length + 1) : raw;
    const failure = kid(tc, "failure"), error = kid(tc, "error"), skipped = kid(tc, "skipped");
    let status: CaseStatus = "passed";
    let diagnostic: Diagnostic | undefined;
    let reason = "";
    const bad = failure ?? error;
    if (bad) {
      status = "failed";
      diagnostic = diagnose(failure ? "failure" : "error", bad.attrs["type"], bad.attrs["message"] ?? "", textOf(bad), ctx, file);
    } else if (skipped) {
      // Surefire prefixes the reason with the exception that aborted the test (org.opentest4j.TestAbortedException: ...): the reason is the rest
      const why = (skipped.attrs["message"]?.trim() || textOf(skipped)).replace(/^[\w.$]+(?:Exception|Error):\s*/, "");
      status = /\b(todo|incomplete|pending)\b/i.test(why) || skipped.attrs["type"] === "todo" ? "incomplete" : "skipped";
      reason = bound(why.trim(), 500);
    }
    const out = [textOf(kid(tc, "system-out")), textOf(kid(tc, "system-err"))].filter(Boolean).join("\n");
    const key = `${suiteName}\u0000${file ?? ""}`;
    const s = suites.get(key) ?? { name: suiteName, ...(file ? { file } : {}), tests: [] };
    suites.set(key, s);
    const r: TestCaseResult = { id: testId(ctx.project, suiteName, name), suite: suiteName, name, status, ...(secondsToMs(tc.attrs["time"]) !== undefined ? { durationMs: secondsToMs(tc.attrs["time"])! } : {}), ...(file ? { file } : {}) };
    if (diagnostic) r.diagnostic = diagnostic;
    if (reason) r.output = reason; // why it was skipped or left incomplete, as the runner stated it
    if (out && status === "failed") r.output = bound(out, 8000, "end");
    s.tests.push(r);
  };
  visit(doc);
  return [...suites.values()];
}

/** Visual Studio TRX (dotnet test --logger trx). */
export function fromTrx(xml: string, ctx: NormalizeContext): SuiteResult[] {
  const doc = parseXml(xml);
  const defs = new Map<string, { className: string; name: string }>();
  for (const u of descendants(doc, "UnitTest")) {
    const tm = kid(u, "TestMethod");
    defs.set(u.attrs["id"] ?? "", { className: tm?.attrs["className"] ?? "tests", name: u.attrs["name"] ?? tm?.attrs["name"] ?? "(unnamed)" });
  }
  const suites = new Map<string, SuiteResult>();
  for (const r of descendants(doc, "UnitTestResult")) {
    const def = defs.get(r.attrs["testId"] ?? "") ?? { className: "tests", name: r.attrs["testName"] ?? "(unnamed)" };
    const suiteName = def.className.replace(/,.*$/, "");
    const outcome = (r.attrs["outcome"] ?? "").toLowerCase();
    const status: CaseStatus = outcome === "passed" ? "passed" : outcome === "failed" || outcome === "error" || outcome === "timeout" ? "failed" : outcome === "notexecuted" ? "skipped" : outcome === "pending" || outcome === "inconclusive" ? "incomplete" : outcome === "aborted" ? "cancelled" : "skipped";
    const output = kid(r, "Output"), info = output && kid(output, "ErrorInfo");
    const dur = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(r.attrs["duration"] ?? "");
    const tc: TestCaseResult = { id: testId(ctx.project, suiteName, def.name), suite: suiteName, name: def.name, status, ...(dur ? { durationMs: Math.round(((Number(dur[1]) * 60 + Number(dur[2])) * 60 + Number(dur[3])) * 1000) } : {}) };
    if (status === "failed") {
      const msg = textOf(info && kid(info, "Message")), st = textOf(info && kid(info, "StackTrace"));
      const type = /^([\w.]+(?:Exception|Error))\b/.exec(msg)?.[1] ?? (/Assert\.\w+\(\) Failure/.test(msg) ? "Xunit.Sdk.XunitException" : undefined);
      tc.diagnostic = outcome === "timeout" ? { code: "PSO_TEST_TIMEOUT", source: "runner-structured", message: bound(msg || "timed out", 2000) } : diagnose("failure", type, msg, st, ctx);
      const so = textOf(output && kid(output, "StdOut"));
      if (so) tc.output = bound(so, 8000, "end");
    }
    const s = suites.get(suiteName) ?? { name: suiteName, tests: [] };
    suites.set(suiteName, s); s.tests.push(tc);
  }
  return [...suites.values()];
}

/** Every JUnit/TRX file of a report directory, in name order (a runner may write one per suite). */
/**
 * The results of Rust's test harness (libtest), read from its standard text output: stable Rust has no structured report (JSON and JUnit
 * need the nightly -Z unstable-options). Each test binary starts with "Running <file>" (or "Doc-tests <crate>"); each test prints
 * "test <name> ... ok | FAILED | ignored[, reason]"; a failure's captured output follows under "---- <name> stdout ----". libtest does not
 * report per-test durations on stable. `keep` drops tests the run selected only to apply a name filter (see the Rust adapter).
 */
export function fromLibtest(output: string, ctx: NormalizeContext, keep: (name: string) => boolean = () => true): SuiteResult[] {
  const suites: SuiteResult[] = [];
  let suite: SuiteResult | undefined;
  const failures = new Map<string, string>();
  const lines = output.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const head = /^\s*(?:Running (?:unittests )?(\S+)|Doc-tests (\S+))/.exec(line);
    if (head) {
      const file = head[1]?.replace(/\\/g, "/");
      suite = { name: file ? file.replace(/^tests\//, "").replace(/\.rs$/, "") : `doc-tests ${head[2]}`, ...(file ? { file } : {}), tests: [] };
      suites.push(suite);
      continue;
    }
    const t = /^test (.+?) \.\.\. (ok|FAILED|ignored(?:, (.*))?)$/.exec(line);
    if (t && suite) {
      const name = t[1]!;
      if (!keep(name)) continue;
      // a scenario generated by pso make:test is #[ignore = "PENDING: ..."] until written: incomplete, never skipped or passed
      const status: CaseStatus = t[2] === "ok" ? "passed" : t[2] === "FAILED" ? "failed" : /\b(pending|todo|incomplete)\b/i.test(t[3] ?? "") ? "incomplete" : "skipped";
      const r: TestCaseResult = { id: testId(ctx.project, suite.name, name), suite: suite.name, name, status, ...(suite.file ? { file: suite.file } : {}) };
      if (t[3]) r.output = bound(t[3], 500);
      suite.tests.push(r);
      continue;
    }
    const f = /^---- (.+?) stdout ----$/.exec(line);
    if (f) {
      const body: string[] = [];
      while (i + 1 < lines.length && !/^---- .+ stdout ----$/.test(lines[i + 1]!) && !/^failures:$/.test(lines[i + 1]!)) body.push(lines[++i]!);
      // the failures of one binary are printed before its summary: key them by suite and name
      failures.set(`${suite?.name ?? ""}\u0000${f[1]}`, body.join("\n").trim());
    }
  }
  for (const s of suites) for (const r of s.tests) {
    if (r.status !== "failed") continue;
    const text = failures.get(`${s.name}\u0000${r.name}`) ?? "";
    const panic = /panicked at [^\n]*:\n([\s\S]*?)(?:\nnote: run with|\nstack backtrace:|$)/.exec(text);
    const message = (panic?.[1] ?? text).trim();
    // an assert!/assert_eq! panic is an assertion; any other panic (unwrap on an error, an explicit panic!) is unexpected
    r.diagnostic = diagnose("failure", /^assertion\b/.test(message) ? undefined : "panic", message, text, ctx, s.file);
    if (text) r.output = bound(text, 8000, "end");
  }
  return suites.filter((s) => s.tests.length > 0);
}

export function readReports(files: Array<{ path: string; format: "junit" | "trx" }>, ctx: NormalizeContext, read: (p: string) => string): SuiteResult[] {
  const all: SuiteResult[] = [];
  for (const f of files) {
    if (!existsSync(f.path)) continue;
    const xml = read(f.path);
    all.push(...(f.format === "trx" ? fromTrx(xml, ctx) : fromJUnit(xml, ctx)));
  }
  // the same suite can be split over files: merge by name
  const merged = new Map<string, SuiteResult>();
  for (const s of all) { const m = merged.get(s.name); if (m) m.tests.push(...s.tests); else merged.set(s.name, { ...s, tests: [...s.tests] }); }
  return [...merged.values()];
}


/** PHPUnit's events log (--log-events-text): which tests were marked incomplete or skipped, and the reason the test gave. The JUnit log
 *  writes both as a bare <skipped/>, so without this an incomplete test would be reported as a plain skip. */
export function applyPhpunitEvents(suites: SuiteResult[], events: string): void {
  const outcome = new Map<string, { status: "incomplete" | "skipped"; reason: string }>();
  const lines = events.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^Test (Marked Incomplete|Skipped) \(([^)]+?)::([^)\s]+)/.exec(lines[i]!);
    if (!m) continue;
    const reason = (lines[i + 1] ?? "").trim();
    outcome.set(`${m[2]!.replace(/\\/g, ".")}::${m[3]}`, { status: m[1] === "Skipped" ? "skipped" : "incomplete", reason: bound(reason, 500) });
  }
  for (const s of suites) for (const t of s.tests) {
    if (t.status !== "skipped" && t.status !== "incomplete") continue;
    const o = outcome.get(`${t.suite}::${t.name.replace(/ with data set .*$/, "")}`);
    if (!o) continue;
    t.status = o.status;
    if (o.reason) t.output = o.reason;
  }
}
