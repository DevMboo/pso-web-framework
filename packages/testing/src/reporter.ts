// node:test reporter used by `pso test` (--test-reporter=@pso/testing/reporter): JUnit XML with the file and line of every test, the
// failure's own error type, message and stack, and the structured expected/actual comparison of node:assert and PSO assertions.
// TODO tests (t.todo, { todo: true }) are reported as incomplete, never as passed.
import { relative, resolve, sep } from "node:path";
import { diffValues, encodePsoDiff, show, type Difference } from "./diff.ts";

interface TestEventData {
  name: string; nesting: number; file?: string; line?: number; column?: number; todo?: string | boolean; skip?: string | boolean;
  details?: { duration_ms?: number; type?: "suite" | "test"; error?: Error & { cause?: unknown; failureType?: string } };
}
interface Case { suite: string[]; name: string; file?: string; line?: number; time: number; status: "passed" | "failed" | "skipped" | "todo"; error?: unknown; reason?: string }

const esc = (s: string): string =>
  // eslint-disable-next-line no-control-regex
  s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const rel = (f: string | undefined): string | undefined => (f ? relative(process.cwd(), f.replace(/^file:\/\/\/?/, "").replace(/^\/([A-Za-z]:)/, "$1")).split(sep).join("/") : undefined);

/** The comparison carried by a failure: the PSO assertion's own, else built from node:assert's actual/expected. */
function comparisonOf(err: unknown): string | undefined {
  const e = err as { message?: string; actual?: unknown; expected?: unknown; operator?: string; generatedMessage?: boolean; code?: string };
  if (!e || typeof e !== "object") return undefined;
  if (typeof e.message === "string" && e.message.includes("PSO-DIFF:")) return undefined; // already structured
  if (e.code !== "ERR_ASSERTION" || !("expected" in e)) return undefined;
  const structural = e.operator === "deepStrictEqual" || e.operator === "deepEqual" || e.operator === "partialDeepStrictEqual";
  const differences: Difference[] = structural ? diffValues(e.expected, e.actual) : [];
  return encodePsoDiff({ v: 1, expected: show(e.expected, 2000), actual: show(e.actual, 2000), ...(differences.length ? { differences } : {}) });
}

function errorParts(err: unknown): { type: string; message: string; body: string } {
  const outer = err as { cause?: unknown; failureType?: string; message?: string; stack?: string; name?: string; code?: string };
  const cause = (outer?.failureType === "testCodeFailure" || outer?.code === "ERR_TEST_FAILURE") && outer.cause !== undefined ? outer.cause : err;
  const c = cause as { name?: string; message?: string; stack?: string; code?: string; constructor?: { name?: string } };
  const type = outer?.failureType === "hookFailure" ? `HookFailure: ${c?.name ?? "Error"}` : outer?.failureType === "cancelledByParent" ? "Cancelled" : (c instanceof Error ? c.constructor?.name || c.name : typeof cause) ?? "Error";
  const message = c instanceof Error ? c.message : show(cause, 2000);
  const extra = comparisonOf(cause);
  return { type: type === "Error" && c?.code === "ERR_TEST_TIMEOUT" ? "TimeoutError" : String(type), message, body: `${(c instanceof Error && c.stack) || message}${extra ? `\n${extra}` : ""}` };
}

export default async function* psoJUnitReporter(source: AsyncIterable<{ type: string; data: TestEventData }>): AsyncGenerator<string> {
  const cases: Case[] = [];
  const stack: Array<{ name: string; nesting: number }> = []; // open describe() blocks
  // what each test file wrote to stderr: when a file fails to load (a syntax error, a crash), node:test reports only "test failed" and the
  // real error is in that output
  const stderr = new Map<string, string>();
  for await (const ev of source) {
    if (ev.type === "test:stderr") {
      const s = ev.data as unknown as { file?: string; message?: string };
      if (s.file && s.message) { const k = resolve(s.file), prev = stderr.get(k) ?? ""; if (prev.length < 16_000) stderr.set(k, prev + s.message); }
      continue;
    }
    if (ev.type === "test:start") {
      while (stack.length && stack[stack.length - 1]!.nesting >= ev.data.nesting) stack.pop();
      stack.push({ name: ev.data.name, nesting: ev.data.nesting });
      continue;
    }
    if (ev.type !== "test:pass" && ev.type !== "test:fail") continue;
    const d = ev.data;
    while (stack.length && stack[stack.length - 1]!.nesting >= d.nesting) stack.pop();
    if (d.details?.type === "suite") continue; // a describe() block: its tests are reported themselves
    const file = rel(d.file);
    const suite = [file ?? "tests", ...stack.map((s) => s.name)];
    const time = (d.details?.duration_ms ?? 0) / 1000;
    // node:test reports a file in which no test ran (all filtered out by a name pattern) as a passing test named after the file: not a test.
    // A FAILING file-level entry is kept, since it is the evidence of a file that crashed while loading.
    const slashes = (s: string): string => s.replace(/\\+/g, "/");
    if (ev.type === "test:pass" && d.nesting === 0 && d.file && d.name && slashes(d.file).endsWith(slashes(d.name))) continue;
    if (ev.type === "test:pass") {
      const todo = d.todo !== undefined && d.todo !== false, skip = d.skip !== undefined && d.skip !== false;
      cases.push({ suite, name: d.name, ...(file ? { file } : {}), ...(d.line ? { line: d.line } : {}), time, status: todo ? "todo" : skip ? "skipped" : "passed", ...(todo || skip ? { reason: typeof (todo ? d.todo : d.skip) === "string" ? String(todo ? d.todo : d.skip) : todo ? "todo" : "skipped" } : {}) });
    } else {
      const todo = d.todo !== undefined && d.todo !== false;
      let error: unknown = d.details?.error;
      const cause = (error as { cause?: unknown } | undefined)?.cause;
      if (d.nesting === 0 && d.file && d.name && slashes(d.file).endsWith(slashes(d.name)) && !(cause instanceof Error)) {
        // the file itself failed: report the error it printed (its type, message and stack) instead of node:test's bare "test failed"
        // eslint-disable-next-line no-control-regex
        const out = (stderr.get(resolve(d.file)) ?? "").replace(/\x1b\[[0-9;]*m/g, "").trim();
        const lines = out.split(/\r?\n/);
        const line = lines.find((l) => /^\s*([\w.]*(Error|Exception)):/.test(l));
        const m = line ? /^\s*([\w.]*(?:Error|Exception)):\s*(.*)$/.exec(line) : null;
        const e = new Error(m ? m[2]! : out ? lines[0]!.slice(0, 500) : "the test file stopped before reporting its tests (it exited, or crashed while loading)");
        e.name = m ? m[1]! : "TestFileFailure";
        Object.defineProperty(e, "constructor", { value: { name: e.name } });
        e.stack = out || e.message;
        error = e;
      }
      cases.push({ suite, name: d.name, ...(file ? { file } : {}), ...(d.line ? { line: d.line } : {}), time, status: todo ? "todo" : "failed", error, ...(todo ? { reason: typeof d.todo === "string" ? d.todo : "todo" } : {}) });
    }
  }
  const bySuite = new Map<string, Case[]>();
  for (const c of cases) { const k = c.suite.join(" > "); bySuite.set(k, [...(bySuite.get(k) ?? []), c]); }
  yield `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n`;
  for (const [name, list] of bySuite) {
    const file = list[0]?.file;
    yield `  <testsuite name="${esc(name)}" tests="${list.length}" failures="${list.filter((c) => c.status === "failed").length}" skipped="${list.filter((c) => c.status === "skipped" || c.status === "todo").length}"${file ? ` file="${esc(file)}"` : ""}>\n`;
    for (const c of list) {
      const attrs = `name="${esc(c.name)}" classname="${esc(name)}" time="${c.time.toFixed(3)}"${c.file ? ` file="${esc(c.file)}"` : ""}${c.line ? ` line="${c.line}"` : ""}`;
      if (c.status === "passed") { yield `    <testcase ${attrs}/>\n`; continue; }
      if (c.status === "skipped" || c.status === "todo") { yield `    <testcase ${attrs}><skipped type="${c.status}" message="${esc(`${c.status === "todo" ? "todo: " : ""}${c.reason ?? ""}`)}"/></testcase>\n`; continue; }
      const p = errorParts(c.error);
      const el = /Assertion/i.test(p.type) ? "failure" : "error";
      yield `    <testcase ${attrs}><${el} type="${esc(p.type)}" message="${esc(p.message.split("\n")[0] ?? "")}">${esc(p.body)}</${el}></testcase>\n`;
    }
    yield `  </testsuite>\n`;
  }
  yield `</testsuites>\n`;
}
