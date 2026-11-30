// PSO fixtures for node:test: isolated temporary directories, a deterministic clock and identifiers, and environment variables restored
// after the test. Each fixture registers its own cleanup on the test context, so tests stay independent of one another.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface TestContextLike {
  after(fn: () => void | Promise<void>): void;
  mock?: { timers: { enable(o?: { apis?: Array<"setTimeout" | "setInterval" | "setImmediate" | "Date">; now?: number | Date }): void; tick(ms: number): void; reset(): void } };
}

/** A new empty directory for this test, removed after it. */
export function tempDir(t: TestContextLike, prefix = "pso-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

/** Environment variables for this test only (undefined removes one); the previous values come back after it. */
export function withEnv(t: TestContextLike, vars: Record<string, string | undefined>): void {
  const before = new Map(Object.keys(vars).map((k) => [k, process.env[k]] as const));
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  t.after(() => { for (const [k, v] of before) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
}

/** A fixed clock (Date and timers) through node:test mock timers; advance it with tick(). */
export function fixedClock(t: TestContextLike, now: string | Date = "2026-01-01T00:00:00.000Z"): { tick(ms: number): void } {
  const mock = t.mock;
  if (!mock) throw new Error("fixedClock needs the node:test context: test(\"name\", (t) => { fixedClock(t); })");
  mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: new Date(now) });
  t.after(() => mock.timers.reset());
  return { tick: (ms) => mock.timers.tick(ms) };
}

/** Deterministic identifiers (prefix-1, prefix-2, ...) for data builders. */
export function sequence(prefix = "id"): () => string {
  let n = 0;
  return () => `${prefix}-${++n}`;
}
