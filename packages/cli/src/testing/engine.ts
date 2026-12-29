// PSO Testing core: the ONE execution engine of `pso test` and the Studio Testing Center. It selects the projects, prepares each one's
// toolchain (native tools or the pinned PSO image), runs the native runner with a time limit and cancellation, reads the runner's
// structured report, and returns the canonical report. Studio runs the same code through `pso test --events`.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpus } from "node:os";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ServiceDecl, WorkspaceConfig } from "@pso/core";
import type { Ctx } from "../commands.ts";
import { programInvocation } from "../proc.ts";
import { installSteps, integrationOf, isNativeRuntime } from "../runtimes/integrations.ts";
import { ensurePrepared } from "../runtimes/lifecycle.ts";
import { dockerRunArgs, type Toolchain } from "../runtimes/toolchain.ts";
import { planFor, FRAMEWORK_LABEL, type TestTarget, type RunnerPlan } from "./adapters.ts";
import { applyThreshold, readCoverage, scopeCoverage } from "./coverage.ts";
import { bound } from "./diff.ts";
import { PROJECT_RESULTS_RETAIN, pruneNewest } from "./export.ts";
import { ensureProjectWorkReadme } from "@pso/frontend/node";
import { applyPhpunitEvents, fromLibtest, readReports } from "./normalize.ts";
import { addCounts, countsOf, newRunId, overallStatus, projectStatus, REPORT_SCHEMA, TESTING_VERSION, zeroCounts, type Category, type Diagnostic, type ProjectResult, type TestReport } from "./report.ts";

export interface RunOptions {
  categories: Category[];
  filter?: string;
  /** re-run exactly these tests (stable ids from the previous run) */
  only?: Map<string, Array<{ suite: string; name: string; file?: string }>>;
  coverage: boolean;
  threshold?: { lines?: number; branches?: number };
  watch: boolean;
  timeoutMs: number;
  concurrency: number;
  signal?: AbortSignal;
  runId?: string;
  onEvent?: (e: TestEvent) => void;
  /** echo the runner's own output while it runs (verbose terminal) */
  onOutput?: (project: string, line: string) => void;
}

export type TestEvent =
  | { type: "run-started"; id: string; projects: Array<{ project: string; kind: string; runtime: string; framework: string; category: Category }> }
  | { type: "project-started"; project: string; category: Category; command: string }
  | { type: "project-finished"; project: string; category: Category; status: ProjectResult["status"]; counts: ProjectResult["counts"]; durationMs: number }
  | { type: "run-finished"; id: string; status: TestReport["status"]; counts: TestReport["counts"] };

const frameworkOf = (t: TestTarget): string => FRAMEWORK_LABEL[t.kind === "fei" || t.kind === "mei" ? t.framework : t.runtime] ?? t.runtime;

/** The projects selected by --service / --orchestrator / --fei / --mei / --all (default: every registered project). */
export function selectTargets(root: string, config: WorkspaceConfig, sel: { service?: string; orchestrator?: string; fei?: string; mei?: string; all?: boolean }): TestTarget[] {
  const svc = (s: ServiceDecl): TestTarget => ({ name: s.name, kind: s.role === "orchestrator" ? "orchestrator" : "service", dir: resolve(root, s.path), runtime: s.runtime, framework: s.runtime });
  const fe = (config.frontends ?? []).map((f) => ({ name: f.name, kind: f.kind, dir: resolve(root, f.path), runtime: "node", framework: f.framework ?? "react" }) as TestTarget);
  const all = [...config.services.map(svc), ...fe];
  const pick = (kind: TestTarget["kind"] | "service-or-orchestrator", name: string): TestTarget => {
    const match = all.filter((t) => (kind === "service-or-orchestrator" ? t.kind === "service" || t.kind === "orchestrator" : t.kind === kind) && (t.name === name || t.name === `${kind}-${name}`));
    if (match.length !== 1) throw Object.assign(new Error(`no ${kind === "service-or-orchestrator" ? "service" : kind} named "${name}" is registered in this workspace`), { hint: `registered: ${all.filter((t) => kind === "service-or-orchestrator" ? t.kind !== "fei" && t.kind !== "mei" : t.kind === kind).map((t) => t.name).join(", ") || "none"}` });
    return match[0]!;
  };
  const chosen: TestTarget[] = [];
  if (sel.service) chosen.push(pick("service-or-orchestrator", sel.service));
  if (sel.orchestrator) chosen.push(pick("orchestrator", sel.orchestrator));
  if (sel.fei) chosen.push(pick("fei", sel.fei));
  if (sel.mei) chosen.push(pick("mei", sel.mei));
  return chosen.length && !sel.all ? chosen : all;
}

/** Whether the project already uses the PSO testing library of its ecosystem. */
/** declared in the project's manifest, and (Node) installed in node_modules: what Studio and testing:install report. */
export function psoTestingState(t: TestTarget): "installed" | "declared" | "absent" {
  if (hasPsoTesting(t)) return "installed";
  if (["spring-boot", "dotnet", "laravel", "fastapi", "django", "rust", "nestjs"].includes(t.runtime)) return "absent";
  try { return /"@pso\/testing"/.test(readFileSync(join(t.dir, "package.json"), "utf8")) ? "declared" : "absent"; } catch { return "absent"; }
}

export function hasPsoTesting(t: TestTarget): boolean {
  const read = (f: string) => { try { return readFileSync(join(t.dir, f), "utf8"); } catch { return ""; } };
  switch (t.runtime) {
    case "spring-boot": return /<artifactId>pso-test<\/artifactId>/.test(read("pom.xml"));
    case "dotnet": return /Pso\.Testing/.test(read("Directory.Packages.props"));
    case "laravel": return /"pso\/testing"/.test(read("composer.json"));
    case "fastapi": case "django": return /pso-testing/.test(read("pyproject.toml"));
    case "rust": return /^pso-testing\s*=/m.test(read("Cargo.toml"));
    case "nestjs": return /"@pso\/testing"/.test(read("package.json")); // the locked dependencies are installed before the tests run
    default: return /"@pso\/testing"/.test(read("package.json")) && existsSync(join(t.dir, "node_modules", "@pso", "testing", "package.json"));
  }
}

function killTree(child: ChildProcess, container?: string): void {
  if (child.pid && child.exitCode === null) {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    else { try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } }
  }
  if (container) spawnSync("docker", ["rm", "-f", container], { stdio: "ignore", windowsHide: true });
}

interface Exec { code: number | null; output: string; timedOut: boolean; cancelled: boolean; error?: string }

function execute(command: string, args: string[], cwd: string, o: { env?: Record<string, string>; timeoutMs: number; signal?: AbortSignal; container?: string; onLine?: (l: string) => void }): Promise<Exec> {
  return new Promise((done) => {
    let output = "", timedOut = false, cancelled = false, settled = false;
    const keep = (s: string) => { output += s; if (output.length > 400_000) output = output.slice(-300_000); };
    let child: ChildProcess;
    try { child = spawn(command, args, { cwd, env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", ...(o.env ?? {}) }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" }); }
    catch (e) { done({ code: null, output: "", timedOut: false, cancelled: false, error: (e as Error).message }); return; }
    let pending = "";
    const onData = (b: Buffer) => { const s = b.toString(); keep(s); if (o.onLine) { pending += s; const lines = pending.split(/\r?\n/); pending = lines.pop() ?? ""; for (const l of lines) o.onLine(l); } };
    child.stdout?.on("data", onData); child.stderr?.on("data", onData);
    const timer = setTimeout(() => { timedOut = true; killTree(child, o.container); }, o.timeoutMs);
    const abort = () => { cancelled = true; killTree(child, o.container); };
    o.signal?.addEventListener("abort", abort, { once: true });
    const finish = (code: number | null, error?: string) => {
      if (settled) return; settled = true; clearTimeout(timer); o.signal?.removeEventListener("abort", abort);
      if (pending && o.onLine) o.onLine(pending);
      if (o.container) spawnSync("docker", ["rm", "-f", o.container], { stdio: "ignore", windowsHide: true });
      done({ code, output, timedOut, cancelled, ...(error ? { error } : {}) });
    };
    child.on("error", (e) => finish(null, e.message));
    child.on("close", (code) => finish(code));
  });
}

const NO_TOOL = /is not recognized as an internal or external command|command not found|ENOENT|No such file or directory.*(mvnw|php|uv|dotnet)|Cannot find module '@pso\/testing|ERR_MODULE_NOT_FOUND.*@pso\/testing|No module named 'pso_testing'|Plugin .* not found|ModuleNotFoundError: No module named 'pytest_cov'|unrecognized arguments: --cov/i;
const COMPILE = /COMPILATION ERROR|error\[E\d{4}\]|could not compile `|cannot find symbol|error CS\d{4}|Build FAILED|SyntaxError|ParseError: syntax error|ERR_INVALID_TYPESCRIPT_SYNTAX|TS\d{4}:|ImportError while (importing|loading)|Interrupted: \d+ errors? during collection|PHP Parse error|syntax error, unexpected/i;
const NO_DRIVER = /No code coverage driver (is )?available|No code coverage driver with/i;
const INFRA = /Cannot connect to the Docker daemon|docker daemon|error during connect|Connection refused.*(5432|6379|5672|9092)|could not connect to server/i;

/** Runs one category of one project. Never throws: every failure becomes a diagnostic of the project result. */
async function runProject(ctx: Ctx, root: string, t: TestTarget, category: Category, o: RunOptions, runId: string): Promise<ProjectResult> {
  const started = new Date();
  const reportDir = join(t.dir, ".pso", "test-results", runId, category);
  ensureProjectWorkReadme(t.dir);
  // 0.3.1: the raw results of older runs are not kept forever (the run history in .infra/work/testing keeps the parsed reports)
  pruneNewest(join(t.dir, ".pso", "test-results"), PROJECT_RESULTS_RETAIN - 1, /^\d{14}-[0-9a-f]{8}$/, runId);
  rmSync(reportDir, { recursive: true, force: true }); mkdirSync(reportDir, { recursive: true });
  const errors: Diagnostic[] = [];
  const result = (extra: Partial<ProjectResult> & Pick<ProjectResult, "runner">): ProjectResult => {
    const suites = extra.suites ?? [];
    const p: ProjectResult = { project: t.name, kind: t.kind, runtime: t.runtime, framework: frameworkOf(t), category, status: "error", startedAt: started.toISOString(), finishedAt: new Date().toISOString(), durationMs: Date.now() - started.getTime(), counts: countsOf(suites), suites, errors, ...extra };
    p.status = projectStatus(p);
    return p;
  };
  const engineError = (code: Diagnostic["code"], message: string, hint?: string, nativeOutput?: string): Diagnostic => ({ code, message, source: "engine", ...(hint ? { hint } : {}), ...(nativeOutput ? { stack: bound(nativeOutput, 6000, "end") } : {}) });

  const psoTesting = hasPsoTesting(t);
  let plan: RunnerPlan;
  const containerDir = "/work";
  let tc: Toolchain | undefined;
  try {
    if (isNativeRuntime(t.runtime)) {
      tc = ensurePrepared(ctx, t.dir, t.runtime);
    }
    const runnerReportDir = tc?.mode === "docker" ? `${containerDir}/${relative(t.dir, reportDir).split(sep).join("/")}` : reportDir;
    plan = planFor(t, { category, ...(o.filter ? { filter: o.filter } : {}), ...(o.only?.get(t.name) ? { only: o.only.get(t.name)! } : {}), coverage: o.coverage, watch: o.watch, reportDir, runnerReportDir, psoTesting, ...(tc ? { toolchainMode: tc.mode } : {}) });
  } catch (e) {
    const err = e as Error & { hint?: string };
    errors.push(engineError(/docker/i.test(err.message) ? "PSO_TEST_INFRA_UNAVAILABLE" : "PSO_TEST_DEPENDENCY_MISSING", err.message, err.hint));
    return result({ runner: { name: t.runtime, command: "", toolchain: "native", exitCode: null } });
  }
  const command = plan.argv.map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a)).join(" ");
  const runner = (exitCode: number | null) => ({ name: plan.runner, command, toolchain: (tc?.mode ?? "native") as "native" | "docker", ...(tc?.image ? { image: tc.image } : {}), exitCode, reportFormat: plan.fromOutput ? `${plan.fromOutput.format} (text output)` : "junit/trx" });
  if (!plan.argv.length) {
    errors.push(engineError("PSO_TEST_NO_TESTS_FOUND", `no ${category} test file in ${t.name}`, category === "unit" ? "unit tests are test/**/<name>.test.ts (other categories: <name>.integration.test.ts, .contract.test.ts, .e2e.test.ts)" : `${category} tests are named <name>.${category}.test.ts`));
    return result({ runner: runner(null) });
  }
  o.onEvent?.({ type: "project-started", project: t.name, category, command });
  for (const d of plan.clean ?? []) rmSync(d, { recursive: true, force: true });

  // dependency resolution first (lock, restore, install): a failure there is a missing dependency, not a test failure
  if (tc) {
    const integ = integrationOf(t.runtime as Parameters<typeof integrationOf>[0]);
    for (const step of installSteps(integ, t.dir)) {
      const inv = tc.mode === "native" ? programInvocation(step[0]!, step.slice(1)) : { command: "docker", args: dockerRunArgs(tc, t.dir, step, { name: `pso-test-${runId}-${t.name}-prep`.slice(0, 120) }) };
      const r = await execute(inv.command, inv.args, t.dir, { timeoutMs: o.timeoutMs, ...(o.signal ? { signal: o.signal } : {}), ...(tc.mode === "docker" ? { container: `pso-test-${runId}-${t.name}-prep`.slice(0, 120) } : {}) });
      if (r.cancelled) { errors.push(engineError("PSO_TEST_CANCELLED", "cancelled while the dependencies were being prepared")); return result({ runner: runner(r.code) }); }
      if (r.code !== 0) { errors.push(engineError(r.timedOut ? "PSO_TEST_TIMEOUT" : "PSO_TEST_DEPENDENCY_MISSING", `\`${step.join(" ")}\` failed: the test dependencies could not be resolved`, "Check the lock file and the package sources (pso testing:install repairs PSO's own entries)", r.output)); return result({ runner: runner(r.code), nativeOutput: bound(r.output, 6000, "end") }); }
    }
  }

  // coverage PSO collects itself: the tools it needs are checked (and installed when the toolchain allows it) before any test runs
  if (o.coverage && tc && plan.collector) {
    const missing = plan.collector.before(tc);
    if (missing) { errors.push(engineError("PSO_TEST_DEPENDENCY_MISSING", missing.error, missing.hint)); return result({ runner: runner(null) }); }
  }

  // the runner itself
  let inv: { command: string; args: string[] };
  const container = tc?.mode === "docker" ? `pso-test-${runId}-${t.name}`.slice(0, 120) : undefined;
  if (t.runtime === "spring-boot") {
    if (!existsSync(join(t.dir, process.platform === "win32" ? "mvnw.cmd" : "mvnw"))) { errors.push(engineError("PSO_TEST_DEPENDENCY_MISSING", `${t.name} has no Maven Wrapper`, "Generated Spring services carry mvnw; restore it from the template")); return result({ runner: runner(null) }); }
    inv = process.platform === "win32" ? { command: "cmd.exe", args: ["/d", "/c", ".\\mvnw.cmd", ...plan.argv.slice(1)] } : { command: "./mvnw", args: plan.argv.slice(1) };
  } else if (tc) {
    inv = tc.mode === "native" ? programInvocation(plan.argv[0]!, plan.argv.slice(1)) : { command: "docker", args: dockerRunArgs(tc, t.dir, plan.argv, { ...(plan.env ? { env: plan.env } : {}), name: container! }) };
  } else {
    if (!existsSync(join(t.dir, "node_modules"))) { errors.push(engineError("PSO_TEST_DEPENDENCY_MISSING", `${t.name}: dependencies are not installed`, t.kind === "fei" || t.kind === "mei" ? "Run `pso frontend:install`" : "Run `npm install` in the project")); return result({ runner: runner(null) }); }
    inv = { command: process.execPath, args: plan.argv.slice(1) };
  }
  const r = await execute(inv.command, inv.args, t.dir, { timeoutMs: o.timeoutMs, ...(o.signal ? { signal: o.signal } : {}), ...(container ? { container } : {}), ...(plan.env ? { env: plan.env } : {}), ...(o.onOutput ? { onLine: (l: string) => o.onOutput!(t.name, l) } : {}) });

  let suites: ProjectResult["suites"] = [];
  try {
    const nctx = { project: t.name, projectDir: t.dir, ...(tc?.mode === "docker" ? { containerDir } : {}), runtime: t.runtime };
    suites = plan.fromOutput ? fromLibtest(r.output, nctx, plan.fromOutput.keep) : readReports(plan.reports(), nctx, (p) => readFileSync(p, "utf8"));
    const oc = plan.outcomes?.();
    if (oc) applyPhpunitEvents(suites, readFileSync(oc.path, "utf8"));
  } catch (e) { errors.push(engineError("PSO_TEST_RUNNER_FAILED", `the runner's report could not be read: ${(e as Error).message}`)); }
  const tests = suites.reduce((n, s) => n + s.tests.length, 0);
  const out = r.output;
  if (r.cancelled) errors.push(engineError("PSO_TEST_CANCELLED", "the execution was cancelled; the runner and its child processes were stopped"));
  else if (r.timedOut) errors.push(engineError("PSO_TEST_TIMEOUT", `the runner did not finish within ${Math.round(o.timeoutMs / 1000)} s and was stopped`, "Raise --timeout, or look for a test that waits forever", out));
  else if (r.error) errors.push(engineError(NO_TOOL.test(r.error) ? "PSO_TEST_DEPENDENCY_MISSING" : "PSO_TEST_RUNNER_FAILED", `the runner could not be started: ${r.error}`));
  else if (o.coverage && NO_DRIVER.test(out)) errors.push(engineError("PSO_TEST_DEPENDENCY_MISSING", "no code coverage driver is available for PHP", "Install pcov or Xdebug, or let PSO use its toolchain image (--toolchain docker), which has pcov", out));
  else if (r.code !== 0 && tests === 0) {
    const code = COMPILE.test(out) ? "PSO_TEST_COMPILATION_FAILED" : NO_TOOL.test(out) ? "PSO_TEST_DEPENDENCY_MISSING" : INFRA.test(out) ? "PSO_TEST_INFRA_UNAVAILABLE" : /No tests (were )?found|No tests executed|no tests ran|No test is available|Zero tests ran|collected 0 items|\d+ deselected/i.test(out) ? "PSO_TEST_NO_TESTS_FOUND" : "PSO_TEST_RUNNER_FAILED";
    errors.push(engineError(code, code === "PSO_TEST_COMPILATION_FAILED" ? "the project or its tests do not compile; no test ran" : code === "PSO_TEST_NO_TESTS_FOUND" ? `no ${category} test was discovered` : `the runner exited with code ${r.code} without reporting test results`, undefined, out));
  } else if (r.code !== 0 && !suites.some((s) => s.tests.some((x) => x.status === "failed"))) {
    // a failing exit code with no failing test: something else failed (a crash after the tests, a set-up error outside a test)
    errors.push(engineError(COMPILE.test(out) ? "PSO_TEST_COMPILATION_FAILED" : "PSO_TEST_RUNNER_FAILED", `the runner exited with code ${r.code} although no reported test failed`, "See the native output (--verbose)", out));
  } else if (tests === 0) errors.push(engineError("PSO_TEST_NO_TESTS_FOUND", `no ${category} test was discovered in ${t.name}`, category === "unit" ? undefined : `mark ${category} tests with the "${category}" category of your runner (see pso docs testing/conventions)`));

  // coverage: only what the tool measured; never computed from anything else
  let coverage: ProjectResult["coverage"];
  let collectError: string | undefined;
  if (o.coverage && tc && plan.collector && !r.cancelled && !r.timedOut && tests > 0) collectError = plan.collector.after(tc)?.error;
  if (o.coverage) {
    const c = collectError ? undefined : plan.coverage?.();
    if (c) {
      try {
        const rootReal = resolve(t.dir);
        const rel = (f: string): string | undefined => {
          let abs = f.replace(/^\/work\//, `${rootReal}${sep}`);
          if (!isAbsolute(abs)) { for (const base of ["", "src/main/java", "app", "src"]) { const cand = join(rootReal, base, abs); if (existsSync(cand)) { abs = cand; break; } } }
          const x = relative(rootReal, abs);
          return x && !x.startsWith("..") && !isAbsolute(x) && !x.split(sep).includes("node_modules") && existsSync(abs) ? x.split(sep).join("/") : undefined;
        };
        coverage = applyThreshold(scopeCoverage(readCoverage(c.path, c.format), rel), o.threshold);
        if (coverage.threshold && !coverage.threshold.met) errors.push(engineError("PSO_TEST_COVERAGE_BELOW_THRESHOLD", `coverage below the threshold: lines ${coverage.lines?.percent ?? "unavailable"}% (min ${o.threshold?.lines ?? "-"}), branches ${coverage.branches?.percent ?? "unavailable"}% (min ${o.threshold?.branches ?? "-"})`));
      } catch (e) { coverage = { unavailable: ["lines", "branches"], reason: `the coverage report could not be read: ${(e as Error).message}` }; }
    } else coverage = { unavailable: ["lines", "branches"], reason: collectError ?? "the runner wrote no coverage report" };
  }
  const p = result({ runner: runner(r.code), suites, ...(coverage ? { coverage } : {}), ...(tests === 0 || errors.length ? { nativeOutput: bound(out, 8000, "end") } : {}) });
  return p;
}

/** Runs the selected projects and categories with bounded concurrency; the report is complete even when some projects fail to run. */
export async function runTests(ctx: Ctx, root: string, config: WorkspaceConfig, targets: TestTarget[], o: RunOptions): Promise<TestReport> {
  const id = o.runId ?? newRunId();
  const started = new Date();
  const jobs = targets.flatMap((t) => o.categories.map((c) => ({ t, c })));
  o.onEvent?.({ type: "run-started", id, projects: jobs.map(({ t, c }) => ({ project: t.name, kind: t.kind, runtime: t.runtime, framework: frameworkOf(t), category: c })) });
  const results: ProjectResult[] = new Array(jobs.length);
  // projects run in parallel; the categories of ONE project run one after the other (they share its build and report folders)
  const groups = targets.map((t) => jobs.map((j, i) => ({ ...j, i })).filter((j) => j.t === t));
  let next = 0;
  const limit = Math.max(1, Math.min(o.concurrency, groups.length || 1));
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < groups.length) for (const { t, c, i } of groups[next++]!) {
      if (o.signal?.aborted) {
        results[i] = { project: t.name, kind: t.kind, runtime: t.runtime, framework: frameworkOf(t), category: c, status: "cancelled", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), durationMs: 0, runner: { name: t.runtime, command: "", toolchain: "native", exitCode: null }, counts: zeroCounts(), suites: [], errors: [{ code: "PSO_TEST_CANCELLED", message: "cancelled before it started", source: "engine" }] };
      } else results[i] = await runProject(ctx, root, t, c, o, id);
      const p = results[i]!;
      o.onEvent?.({ type: "project-finished", project: p.project, category: c, status: p.status, counts: p.counts, durationMs: p.durationMs });
    }
  }));
  const counts = results.reduce((a, p) => addCounts(a, p.counts), zeroCounts());
  const report: TestReport = {
    schema: REPORT_SCHEMA, pso: TESTING_VERSION, id, workspace: config.name, startedAt: started.toISOString(), finishedAt: new Date().toISOString(), durationMs: Date.now() - started.getTime(),
    status: overallStatus(results), request: { categories: o.categories, projects: [...new Set(targets.map((t) => t.name))], ...(o.filter ? { filter: o.filter } : {}), ...(o.only ? { failedOnly: true } : {}), coverage: o.coverage }, counts, projects: results,
  };
  o.onEvent?.({ type: "run-finished", id, status: report.status, counts });
  return report;
}

export const defaultConcurrency = (): number => Math.max(1, Math.min(4, Math.floor(cpus().length / 4) || 1));
