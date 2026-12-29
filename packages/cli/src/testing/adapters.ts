// What each native runner needs to run one PSO test category and write a structured report. Native runners execute the tests; the adapter
// only translates the PSO request (category, filter, failed tests, coverage) into the runner's own options and says where the report is.
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { Toolchain } from "../runtimes/toolchain.ts";
import type { Category, Coverage, ProjectKind } from "./report.ts";
import { collect, coverageEnv, llvmTools } from "./rust-coverage.ts";

export interface TestTarget { name: string; kind: ProjectKind; dir: string; runtime: string; framework: string }

export interface PlanRequest {
  category: Category;
  /** a test name / pattern the developer gave (--filter) */
  filter?: string;
  /** stable selections from a previous run (--failed): suite + name of each test */
  only?: Array<{ suite: string; name: string; file?: string }>;
  coverage: boolean;
  watch: boolean;
  /** absolute directory for this run's report files, inside the project */
  reportDir: string;
  /** the same directory as the runner sees it (the toolchain image mounts the project at /work) */
  runnerReportDir: string;
  /** the project has the PSO testing library (else only the runner's own reporting is used) */
  psoTesting: boolean;
  /** how the runner is started: on the machine or in the PSO toolchain image */
  toolchainMode?: Toolchain["mode"];
}

export interface RunnerPlan {
  runner: string;
  /** the program and its arguments (resolved through the toolchain: native or the PSO image) */
  argv: string[];
  env?: Record<string, string>;
  /** structured result files written by the runner */
  reports: () => Array<{ path: string; format: "junit" | "trx" }>;
  coverage?: () => { path: string; format: Coverage["format"] } | undefined;
  /** why a requested option cannot be honoured by this runner (reported, never silently ignored) */
  unsupported: Array<{ option: string; reason: string }>;
  /** report and coverage directories the runner always writes itself: emptied before the run, so a stale report is never read */
  clean?: string[];
  /** a second structured log that states what the JUnit report loses (PHPUnit: why a test is incomplete or skipped) */
  outcomes?: () => { path: string; format: "phpunit-events" } | undefined;
  /** runners without a report file (Rust's libtest on stable): the results are read from the runner's own output */
  fromOutput?: { format: "libtest"; keep?: (name: string) => boolean };
  /** coverage PSO collects itself around the run (Rust: llvm-tools): `before` may refuse with a missing tool, `after` writes the report */
  collector?: {
    before: (tc: Toolchain) => { error: string; hint: string } | undefined;
    after: (tc: Toolchain) => { error: string } | undefined;
  };
}

export const CATEGORY_TAGS: Record<Exclude<Category, "unit">, string> = { contract: "contract", integration: "integration", e2e: "e2e" };
const OTHERS = ["integration", "contract", "e2e"];
const files = (dir: string, re: RegExp, max = 2000): string[] => {
  const out: string[] = [];
  const walk = (d: string): void => {
    if (out.length >= max || !existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p); else if (re.test(e.name)) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
};
const newest = (dir: string, re: RegExp): string | undefined => {
  const found = files(dir, re, 50).map((p) => ({ p, t: statSync(p).mtimeMs })).sort((a, b) => b.t - a.t);
  return found[0]?.p;
};
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ------------------------------------------------------------------------------------------------ Node.js: orchestrator, Node services, FEI, MEI
/** Test files of a node:test project by category: `x.test.ts` is unit; `x.integration.test.ts`, `x.contract.test.ts`, `x.e2e.test.ts` the others. */
export function nodeTestFiles(dir: string, category: Category): string[] {
  const all = ["test", "tests"].flatMap((d) => files(join(dir, d), /\.test\.(ts|tsx|mts|js|mjs)$/));
  return all.filter((f) => {
    const m = /\.(integration|contract|e2e)\.test\.[a-z]+$/.exec(f);
    return category === "unit" ? !m : m?.[1] === category;
  });
}

function nodePlan(t: TestTarget, r: PlanRequest): RunnerPlan {
  const tests = nodeTestFiles(t.dir, r.category).map((f) => relative(t.dir, f).split(sep).join("/"));
  const out = join(r.reportDir, "junit.xml"), lcov = join(r.reportDir, "lcov.info");
  // --filter is a case-insensitive substring of the test name, as with pytest -k (node reads "/…/i" as a regular expression literal).
  const names = r.only?.length ? r.only.map((x) => `^${escapeRe(x.name)}$`).join("|") : r.filter ? `/${escapeRe(r.filter)}/i` : undefined;
  const argv = ["node", ...(r.psoTesting ? ["--import", "@pso/testing/register"] : []), "--test", "--test-concurrency=1", "--test-force-exit",
    `--test-reporter=${r.psoTesting ? "@pso/testing/reporter" : "junit"}`, `--test-reporter-destination=${out}`, "--test-reporter=spec", "--test-reporter-destination=stdout",
    ...(names ? [`--test-name-pattern=${names}`] : []),
    ...(r.coverage ? ["--experimental-test-coverage", "--test-reporter=lcov", `--test-reporter-destination=${lcov}`, "--test-coverage-exclude=**/node_modules/**", "--test-coverage-exclude=test/**", "--test-coverage-exclude=tests/**"] : []),
    ...(r.watch ? ["--watch"] : []), ...tests];
  // no test file of this category: nothing to run (the engine reports PSO_TEST_NO_TESTS_FOUND)
  return { runner: "node:test", argv: tests.length ? argv : [], reports: () => [{ path: out, format: "junit" }], ...(r.coverage ? { coverage: () => (existsSync(lcov) ? { path: lcov, format: "lcov" as const } : undefined) } : {}), unsupported: [] };
}

// ------------------------------------------------------------------------------------------------ Spring Boot: Maven Surefire + JUnit 5 tags
export const JACOCO = "org.jacoco:jacoco-maven-plugin:0.8.14";
function springPlan(t: TestTarget, r: PlanRequest): RunnerPlan {
  const groups = r.category === "unit" ? [`-DexcludedGroups=${OTHERS.join(",")}`] : [`-Dgroups=${CATEGORY_TAGS[r.category]}`];
  const selection = r.only?.length ? [`-Dtest=${[...new Set(r.only.map((x) => `${x.suite.split(".").pop()}#${x.name.replace(/\(.*$/, "")}`))].join(",")}`] : r.filter ? [`-Dtest=${/[#*,!]/.test(r.filter) ? r.filter : `*${r.filter}*,#*${r.filter}*`}`] : []; // a class or a method whose name contains the filter
  const argv = ["mvnw", "-B", "-ntp", ...(r.coverage ? [`${JACOCO}:prepare-agent`] : []), "test", ...(r.coverage ? [`${JACOCO}:report`] : []),
    "-Dsurefire.failIfNoSpecifiedTests=false", "-Dmaven.test.failure.ignore=false", ...groups, ...selection];
  const xml = join(t.dir, "target", "site", "jacoco", "jacoco.xml");
  return {
    runner: "maven-surefire (JUnit 5)", argv,
    // Surefire always writes target/surefire-reports (its reportsDirectory has no command-line property)
    reports: () => files(join(t.dir, "target", "surefire-reports"), /^TEST-.*\.xml$/).map((p) => ({ path: p, format: "junit" as const })),
    clean: [join(t.dir, "target", "surefire-reports"), join(t.dir, "target", "site", "jacoco"), join(t.dir, "target", "jacoco.exec")],
    ...(r.coverage ? { coverage: () => (existsSync(xml) ? { path: xml, format: "jacoco" as const } : undefined) } : {}),
    unsupported: r.watch ? [{ option: "--watch", reason: "Maven Surefire has no watch mode; run `pso test --service <name>` again, or use your IDE's continuous testing" }] : [],
  };
}

// ------------------------------------------------------------------------------------------------ ASP.NET Core: xUnit v3 on Microsoft.Testing.Platform
function dotnetPlan(t: TestTarget, r: PlanRequest): RunnerPlan {
  const traits = r.category === "unit" ? OTHERS.flatMap((c) => ["--filter-not-trait", `Category=${c}`]) : ["--filter-trait", `Category=${CATEGORY_TAGS[r.category]}`];
  const sel = r.only?.length ? [...new Set(r.only.map((x) => `${x.suite}.${x.name.replace(/\(.*$/, "").replace(/^.*\./, "")}`))].flatMap((m) => ["--filter-method", m]) : r.filter ? ["--filter-method", `*${r.filter}*`] : [];
  const argv = ["dotnet", "test", "-c", "Release", "--results-directory", r.runnerReportDir, "--report-xunit-junit", "--report-xunit-junit-filename", "junit.xml", ...traits, ...sel,
    ...(r.coverage ? ["--coverage", "--coverage-output-format", "cobertura", "--coverage-output", "coverage.cobertura.xml"] : [])];
  return {
    runner: "xunit.v3 (Microsoft.Testing.Platform)", argv,
    reports: () => files(r.reportDir, /\.junit\.xml$|^junit\.xml$/).map((p) => ({ path: p, format: "junit" as const })),
    ...(r.coverage ? { coverage: () => { const p = newest(r.reportDir, /coverage\.cobertura\.xml$/); return p ? { path: p, format: "cobertura" as const } : undefined; } } : {}),
    unsupported: r.watch ? [{ option: "--watch", reason: "run `dotnet watch test` in the project for continuous testing; PSO does not wrap it" }] : [],
  };
}

// ------------------------------------------------------------------------------------------------ Laravel: PHPUnit groups
function laravelPlan(t: TestTarget, r: PlanRequest): RunnerPlan {
  const junit = `${r.runnerReportDir}/junit.xml`, clover = `${r.runnerReportDir}/clover.xml`;
  const groups = r.category === "unit" ? ["--exclude-group", OTHERS.join(",")] : ["--group", CATEGORY_TAGS[r.category]];
  // PHPUnit matches --filter against "Class::method" (plus " with data set ..."): anchor on the method after "::"
  const names = r.only?.length ? `/::(${r.only.map((x) => escapeRe(x.name.replace(/ with data set .*$/, ""))).join("|")})( with data set .*)?$/` : r.filter;
  const argv = ["php", "vendor/bin/phpunit", "--log-junit", junit, "--log-events-text", `${r.runnerReportDir}/events.txt`, ...groups, ...(names ? ["--filter", names] : []), ...(r.coverage ? ["--coverage-clover", clover] : [])];
  return {
    runner: "PHPUnit", argv,
    reports: () => [{ path: join(r.reportDir, "junit.xml"), format: "junit" }],
    // PHPUnit's JUnit log writes an incomplete test as a bare <skipped/>: its events log says which tests were incomplete, and why
    outcomes: () => (existsSync(join(r.reportDir, "events.txt")) ? { path: join(r.reportDir, "events.txt"), format: "phpunit-events" as const } : undefined),
    ...(r.coverage ? { coverage: () => (existsSync(join(r.reportDir, "clover.xml")) ? { path: join(r.reportDir, "clover.xml"), format: "clover" as const } : undefined) } : {}),
    unsupported: r.watch ? [{ option: "--watch", reason: "PHPUnit has no watch mode" }] : [],
  };
}

// ------------------------------------------------------------------------------------------------ FastAPI and Django: pytest markers
function pytestPlan(t: TestTarget, r: PlanRequest): RunnerPlan {
  const marker = r.category === "unit" ? OTHERS.map((m) => `not ${m}`).join(" and ") : CATEGORY_TAGS[r.category];
  const nodeIds = r.only?.length ? [...new Set(r.only.map((x) => (x.file ? `${x.file}::${x.name}` : "")).filter(Boolean))] : [];
  const kexpr = r.only?.length && !nodeIds.length ? r.only.map((x) => x.name.replace(/\[.*$/, "")).join(" or ") : r.filter;
  const src = t.runtime === "django" ? "." : "app";
  // pso-testing's pytest plugin is loaded by its pytest11 entry point (when installed); nothing to pass here
  const argv = ["uv", "run", "pytest", "-q", `--junitxml=${r.runnerReportDir}/junit.xml`, "-o", "junit_family=xunit2", "-m", marker,
    ...(kexpr ? ["-k", kexpr] : []), ...(r.coverage ? [`--cov=${src}`, `--cov-report=xml:${r.runnerReportDir}/coverage.xml`, "--cov-report=term:skip-covered"] : []), ...nodeIds];
  return {
    runner: "pytest", argv,
    reports: () => [{ path: join(r.reportDir, "junit.xml"), format: "junit" }],
    ...(r.coverage ? { coverage: () => (existsSync(join(r.reportDir, "coverage.xml")) ? { path: join(r.reportDir, "coverage.xml"), format: "cobertura" as const } : undefined) } : {}),
    unsupported: r.watch ? [{ option: "--watch", reason: "pytest has no built-in watch mode" }] : [],
  };
}

// ------------------------------------------------------------------------------------------------ Rust: libtest, categories by module
/**
 * A Rust test's category is the module it sits in: `mod integration { ... }` (names `integration::...`), `mod contract`, `mod e2e`;
 * every other test is a unit test. libtest selects by substring of the name (a test matching any filter runs, then every --skip applies),
 * so a category plus a --filter runs the filter's matches outside the other categories and keeps only the category's in the report.
 */
function rustPlan(t: TestTarget, r: PlanRequest): RunnerPlan {
  const inCategory = (name: string): boolean => r.category === "unit" ? !OTHERS.some((c) => name.includes(`${c}::`)) : name.includes(`${CATEGORY_TAGS[r.category]}::`);
  const others = OTHERS.filter((c) => c !== (r.category === "unit" ? "" : CATEGORY_TAGS[r.category])).flatMap((c) => ["--skip", `${c}::`]);
  const harness = r.only?.length ? ["--exact", ...new Set(r.only.map((x) => x.name))]
    : r.filter ? [r.filter, ...others]
      : r.category === "unit" ? others : [`${CATEGORY_TAGS[r.category]}::`];
  const plan: RunnerPlan = {
    runner: "cargo test (libtest)", argv: ["cargo", "test", "--locked", "--no-fail-fast", "--", ...harness, "--color", "never"],
    reports: () => [], fromOutput: { format: "libtest", keep: inCategory }, unsupported: [],
  };
  if (!r.coverage) return plan;
  // line coverage: an instrumented build in its own target directory, the profiles merged and exported by the toolchain's llvm-tools
  const env = coverageEnv(r.runnerReportDir, r.toolchainMode ?? "native");
  const lcov = join(r.reportDir, "lcov.info");
  let tools: ReturnType<typeof llvmTools> | undefined;
  return {
    ...plan, runner: "cargo test (libtest, -C instrument-coverage)", env,
    coverage: () => (existsSync(lcov) ? { path: lcov, format: "lcov" } : undefined),
    collector: {
      before: (tc) => { tools = llvmTools(tc, t.dir); return "error" in tools ? tools : undefined; },
      after: (tc) => {
        if (!tools || "error" in tools) return { error: "the llvm-tools of the toolchain are not available" };
        const out = collect(tc, t.dir, tools, r.reportDir, r.runnerReportDir, env);
        return "error" in out ? out : undefined;
      },
    },
  };
}

export function planFor(t: TestTarget, r: PlanRequest): RunnerPlan {
  switch (t.runtime) {
    case "spring-boot": return springPlan(t, r);
    case "dotnet": return dotnetPlan(t, r);
    case "laravel": return laravelPlan(t, r);
    case "fastapi": case "django": return pytestPlan(t, r);
    case "rust": return rustPlan(t, r);
    default: return nodePlan(t, r);
  }
}

export const FRAMEWORK_LABEL: Record<string, string> = {
  "spring-boot": "Spring Boot (JUnit 5)", dotnet: "ASP.NET Core (xUnit v3)", laravel: "Laravel (PHPUnit)", fastapi: "FastAPI (pytest)", django: "Django (pytest-django)", rust: "PSO for Rust (cargo test)", nestjs: "NestJS (node:test)",
  node: "Node.js (node:test)", react: "React (node:test, Testing Library)", angular: "Angular (node:test, TestBed)", vue: "Vue (node:test, Vue Test Utils)",
};
