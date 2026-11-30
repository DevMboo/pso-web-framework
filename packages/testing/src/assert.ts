// PSO assertions for node:test. They complement node:assert (which stays fully usable): each failure is a real node:assert
// AssertionError (IDEs, the native reporters and `assert.rejects` keep working) that also carries the structured comparison PSO reports
// show: the differing paths with typed expected and actual values (the `PSO-DIFF:` line of the message, read by `pso test`).
import { AssertionError } from "node:assert";
import { diffLines, diffValues, encodePsoDiff, show, type Difference } from "./diff.ts";

export class PsoAssertionError extends AssertionError {
  readonly differences: Difference[];
  constructor(o: { message: string; expected?: unknown; actual?: unknown; differences?: Difference[]; operator: string; code?: string; stackStart?: Function }) {
    const diffs = o.differences ?? [];
    const payload = encodePsoDiff({ v: 1, message: o.message, ...(o.expected !== undefined || "expected" in o ? { expected: show(o.expected, 2000) } : {}), ...(o.actual !== undefined || "actual" in o ? { actual: show(o.actual, 2000) } : {}), ...(diffs.length ? { differences: diffs } : {}), ...(o.code ? { code: o.code } : {}) });
    const lines = diffs.length ? diffs.slice(0, 8).map((d) => `  ${d.path}: expected ${d.expected ?? "(absent)"}, actual ${d.actual ?? "(absent)"}`)
      : "expected" in o || "actual" in o ? [`  Expected: ${show(o.expected, 300)}`, `  Actual:   ${show(o.actual, 300)}`] : [];
    super({ message: `${o.message}${lines.length ? `\n${lines.join("\n")}${diffs.length > 8 ? `\n  ... ${diffs.length - 8} more` : ""}` : ""}\n${payload}`, actual: o.actual, expected: o.expected, operator: o.operator, stackStartFn: o.stackStart as never });
    this.name = "PsoAssertionError";
    this.differences = diffs;
  }
}

/** Strict equality of primitives (Object.is); for objects use assertEquals. */
export function assertSame<T>(actual: T, expected: T, message = "values differ"): void {
  if (Object.is(actual, expected)) return;
  throw new PsoAssertionError({ message, expected, actual, operator: "same", stackStart: assertSame, differences: typeof actual === "string" && typeof expected === "string" && (actual.includes("\n") || expected.includes("\n")) ? diffLines(expected, actual) : [] });
}

/** Deep, strict structural equality: the failure lists every differing path ($.status, $.items[2].price, ...). */
export function assertEquals(actual: unknown, expected: unknown, message = "the value is not the expected one"): void {
  const diffs = diffValues(expected, actual);
  if (!diffs.length) return;
  throw new PsoAssertionError({ message, expected, actual, differences: diffs, operator: "deepStrictEqual", stackStart: assertEquals });
}

/** `actual` contains at least the properties of `expected` (nested objects compared the same way; arrays must match exactly). */
export function assertMatches(actual: unknown, expected: Record<string, unknown> | unknown[], message = "the value does not match the expected shape"): void {
  const subset = (e: unknown, a: unknown): unknown => {
    if (e === null || typeof e !== "object" || Array.isArray(e) || a === null || typeof a !== "object" || Array.isArray(a)) return a;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(e as object)) if (k in (a as object)) out[k] = subset((e as Record<string, unknown>)[k], (a as Record<string, unknown>)[k]);
    return out;
  };
  const diffs = diffValues(expected, subset(expected, actual));
  if (!diffs.length) return;
  throw new PsoAssertionError({ message, expected, actual, differences: diffs, operator: "matches", stackStart: assertMatches });
}

/** The collection (array, Set, Map keys, string) contains the item (deep equality for objects). */
export function assertContains(collection: Iterable<unknown> | string, item: unknown, message = "the collection does not contain the expected item"): void {
  if (typeof collection === "string") { if (typeof item === "string" && collection.includes(item)) return; }
  else for (const x of collection) if (!diffValues(item, x).length) return;
  throw new PsoAssertionError({ message, expected: item, actual: typeof collection === "string" ? collection : [...collection].slice(0, 50), operator: "contains", stackStart: assertContains });
}

type ErrorMatcher = (new (...a: never[]) => Error) | RegExp | { name?: string; message?: string | RegExp; code?: string } | ((e: unknown) => boolean);

function check(e: unknown, m: ErrorMatcher | undefined): string | undefined {
  if (!m) return undefined;
  if (typeof m === "function" && (m.prototype instanceof Error || m === Error)) return e instanceof (m as new () => Error) ? undefined : `expected an instance of ${m.name}`;
  if (typeof m === "function") return (m as (e: unknown) => boolean)(e) ? undefined : "the error did not satisfy the predicate";
  if (m instanceof RegExp) return m.test(String((e as Error)?.message ?? e)) ? undefined : `the message does not match ${m}`;
  const err = e as { name?: string; message?: string; code?: string };
  if (m.name !== undefined && err?.name !== m.name) return `expected name ${JSON.stringify(m.name)}`;
  if (m.code !== undefined && err?.code !== m.code) return `expected code ${JSON.stringify(m.code)}`;
  if (m.message !== undefined && !(m.message instanceof RegExp ? m.message.test(String(err?.message)) : err?.message === m.message)) return `expected message ${m.message instanceof RegExp ? m.message : JSON.stringify(m.message)}`;
  return undefined;
}
const describeMatcher = (m: ErrorMatcher | undefined): string => (!m ? "an error" : typeof m === "function" && m.prototype instanceof Error ? m.name : m instanceof RegExp ? `an error matching ${m}` : typeof m === "function" ? "an error satisfying the predicate" : JSON.stringify(m));
const describeError = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : show(e));

/** The function throws, and the error matches. Returns the error for further assertions. */
export function assertThrows(fn: () => unknown, matcher?: ErrorMatcher, message?: string): unknown {
  let thrown: unknown, did = false;
  try { fn(); } catch (e) { thrown = e; did = true; }
  if (!did) throw new PsoAssertionError({ message: message ?? `expected ${describeMatcher(matcher)} to be thrown`, expected: describeMatcher(matcher), actual: "no exception was thrown", operator: "throws", stackStart: assertThrows });
  const why = check(thrown, matcher);
  if (why) throw new PsoAssertionError({ message: message ?? `the wrong error was thrown (${why})`, expected: describeMatcher(matcher), actual: describeError(thrown), operator: "throws", stackStart: assertThrows });
  return thrown;
}

/** The promise (or async function) rejects, and the error matches. Returns the error. */
export async function assertRejects(p: Promise<unknown> | (() => Promise<unknown>), matcher?: ErrorMatcher, message?: string): Promise<unknown> {
  let thrown: unknown, did = false;
  try { await (typeof p === "function" ? p() : p); } catch (e) { thrown = e; did = true; }
  if (!did) throw new PsoAssertionError({ message: message ?? `expected the operation to reject with ${describeMatcher(matcher)}`, expected: describeMatcher(matcher), actual: "the operation completed without an error", operator: "rejects", stackStart: assertRejects });
  const why = check(thrown, matcher);
  if (why) throw new PsoAssertionError({ message: message ?? `the operation rejected with the wrong error (${why})`, expected: describeMatcher(matcher), actual: describeError(thrown), operator: "rejects", stackStart: assertRejects });
  return thrown;
}

/** JSON text equals the expected value (compared as data, so key order and whitespace do not matter). */
export function assertJson(text: string, expected: unknown, message = "the JSON document is not the expected one"): void {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (e) { throw new PsoAssertionError({ message: `${message}: not valid JSON (${(e as Error).message})`, expected, actual: text.slice(0, 500), operator: "json", stackStart: assertJson }); }
  const diffs = diffValues(expected, parsed);
  if (diffs.length) throw new PsoAssertionError({ message, expected, actual: parsed, differences: diffs, operator: "json", stackStart: assertJson });
}

/**
 * Marks a generated or unfinished test as INCOMPLETE: it is reported as incomplete (never as passed) until someone writes it.
 * Use it inside node:test: `test("rejects unavailable stock", (t) => pending(t, "write the scenario"))`.
 */
export function pending(t: { todo: (message?: string) => void }, why = "the test scenario is not written yet"): void {
  t.todo(why);
}
