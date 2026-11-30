// The canonical PSO test report (schema "pso.test-report/1"): one contract for the CLI, Studio, CI/CD and AI agents, whatever native runner
// produced the results. Every field that a runner did not provide is ABSENT or listed in `unavailable`: nothing is invented.
import { createHash, randomUUID } from "node:crypto";

export const REPORT_SCHEMA = "pso.test-report/1";
export const TESTING_VERSION = "0.3.0";

export const CATEGORIES = ["unit", "contract", "integration", "e2e"] as const;
export type Category = (typeof CATEGORIES)[number];

// keys are quoted: the documentation build reads the canonical message of each code from the compiled file
export const DIAGNOSTIC_CODES = {
  "PSO_TEST_ASSERTION_FAILED": "Expected and actual results differ",
  "PSO_TEST_UNEXPECTED_EXCEPTION": "The test threw an exception it did not expect",
  "PSO_TEST_TIMEOUT": "The execution exceeded its time limit",
  "PSO_TEST_COMPILATION_FAILED": "The project or its tests do not compile",
  "PSO_TEST_DEPENDENCY_MISSING": "A dependency or tool the tests need is missing",
  "PSO_TEST_SETUP_FAILED": "The test preparation (fixture, set-up, before hook) failed",
  "PSO_TEST_INFRA_UNAVAILABLE": "Infrastructure the tests need (database, broker, browser, container engine) is unavailable",
  "PSO_TEST_CONTRACT_MISMATCH": "A contract (schema, envelope, API) is incompatible",
  "PSO_TEST_COVERAGE_BELOW_THRESHOLD": "Coverage is below the configured threshold",
  "PSO_TEST_RUNNER_FAILED": "The native runner failed without reporting test results",
  "PSO_TEST_NO_TESTS_FOUND": "No test was discovered",
  "PSO_TEST_CANCELLED": "The execution was cancelled",
} as const;
export type DiagnosticCode = keyof typeof DIAGNOSTIC_CODES;

export type ProjectKind = "service" | "orchestrator" | "fei" | "mei";
export type CaseStatus = "passed" | "failed" | "skipped" | "cancelled" | "incomplete";
export type RunStatus = "passed" | "failed" | "error" | "cancelled" | "no-tests";

/** One difference between expected and actual, at a JSON path (`$` is the whole value). */
import type { Difference } from "@pso/testing/diff";
export type { Difference };

export interface Location { file: string; line?: number; column?: number }

export interface Diagnostic {
  code: DiagnosticCode;
  message: string;
  /** where the values came from: a PSO assertion (structured), the runner's own structure, or text the runner printed */
  source: "pso-assertion" | "runner-structured" | "runner-text" | "engine";
  expected?: string;
  actual?: string;
  differences?: Difference[];
  location?: Location;
  exception?: { type?: string; message?: string };
  /** the original native stack trace (redacted, bounded) */
  stack?: string;
  /** fields that could not be determined from what the runner reported */
  unavailable?: string[];
  hint?: string;
}

export interface TestCaseResult {
  /** stable across runs: project + suite + name (used by --failed, history and Studio) */
  id: string;
  suite: string;
  name: string;
  status: CaseStatus;
  durationMs?: number;
  file?: string;
  diagnostic?: Diagnostic;
  /** captured output of this test (redacted, bounded) */
  output?: string;
}

export interface SuiteResult { name: string; file?: string; tests: TestCaseResult[] }

export interface Counts { total: number; passed: number; failed: number; skipped: number; cancelled: number; incomplete: number }

export interface CoverageMetric { covered: number; total: number; percent: number }
export interface FileCoverage { file: string; lines?: CoverageMetric; branches?: CoverageMetric; uncoveredLines?: number[] }
export interface Coverage {
  format: "jacoco" | "cobertura" | "lcov" | "clover";
  lines?: CoverageMetric;
  branches?: CoverageMetric;
  files: FileCoverage[];
  /** metrics this runner/format does not provide */
  unavailable: string[];
  threshold?: { lines?: number; branches?: number; met: boolean };
}

export interface ProjectResult {
  project: string;
  kind: ProjectKind;
  runtime: string;
  framework: string;
  category: Category;
  status: RunStatus;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  runner: { name: string; command: string; toolchain: "native" | "docker"; image?: string; exitCode: number | null; reportFormat?: string };
  counts: Counts;
  suites: SuiteResult[];
  /** failures that are not one test's: compilation, missing dependency, crash, no tests, timeout, cancellation */
  errors: Diagnostic[];
  coverage?: Coverage | { unavailable: string[]; reason: string };
  /** the last lines of the native output, kept when the runner did not produce a structured report (redacted, bounded) */
  nativeOutput?: string;
}

export interface TestReport {
  schema: typeof REPORT_SCHEMA;
  pso: string;
  id: string;
  workspace: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: RunStatus;
  request: { categories: Category[]; projects: string[]; filter?: string; failedOnly?: boolean; coverage: boolean };
  counts: Counts;
  projects: ProjectResult[];
}

export const testId = (project: string, suite: string, name: string): string =>
  createHash("sha256").update(`${project}\u0000${suite}\u0000${name}`).digest("hex").slice(0, 16);

export const newRunId = (): string => `${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`;

export const zeroCounts = (): Counts => ({ total: 0, passed: 0, failed: 0, skipped: 0, cancelled: 0, incomplete: 0 });

export function countsOf(suites: SuiteResult[]): Counts {
  const c = zeroCounts();
  for (const s of suites) for (const t of s.tests) { c.total++; c[t.status]++; }
  return c;
}

export function addCounts(a: Counts, b: Counts): Counts {
  return { total: a.total + b.total, passed: a.passed + b.passed, failed: a.failed + b.failed, skipped: a.skipped + b.skipped, cancelled: a.cancelled + b.cancelled, incomplete: a.incomplete + b.incomplete };
}

/**
 * The status of one project run. A run is NEVER "passed" when the runner failed, compilation failed, nothing ran, or the exit code says
 * otherwise: test results alone do not overrule a failing exit code.
 */
export function projectStatus(p: Pick<ProjectResult, "counts" | "errors" | "runner">): RunStatus {
  if (p.errors.some((e) => e.code === "PSO_TEST_CANCELLED")) return "cancelled";
  if (p.counts.failed > 0) return "failed";
  if (p.errors.some((e) => e.code !== "PSO_TEST_NO_TESTS_FOUND" && e.code !== "PSO_TEST_COVERAGE_BELOW_THRESHOLD")) return "error";
  if (p.errors.some((e) => e.code === "PSO_TEST_COVERAGE_BELOW_THRESHOLD")) return "failed";
  if (p.counts.total === 0 || p.errors.some((e) => e.code === "PSO_TEST_NO_TESTS_FOUND")) return "no-tests";
  if (p.runner.exitCode !== 0) return "error";
  return "passed";
}

export function overallStatus(projects: ProjectResult[]): RunStatus {
  const s = projects.map((p) => p.status);
  if (s.includes("cancelled")) return "cancelled";
  if (s.includes("error")) return "error";
  if (s.includes("failed")) return "failed";
  if (!s.length || s.every((x) => x === "no-tests")) return "no-tests";
  return "passed";
}

/** Process exit codes: 0 passed, 1 test failures, 2 usage, 3 runner/compilation/infrastructure error, 4 no tests, 130 cancelled. */
export const EXIT_CODES: Record<RunStatus, number> = { passed: 0, failed: 1, error: 3, "no-tests": 4, cancelled: 130 };
