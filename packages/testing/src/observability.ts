// PSO observability testing: the structured log lines of the PSO runtime captured in memory (no stdout), and correlation id and trace
// context assertions. The capture uses the logger's own sink, so a test sees exactly what production would write.
import { resetLogging, setLogSink } from "@pso/http";
import { PsoAssertionError } from "./assert.ts";

export interface CapturedLog { level: string; msg: string; [field: string]: unknown }

export class LogCapture {
  readonly lines: CapturedLog[] = [];
  constructor() { setLogSink((line) => { try { this.lines.push(JSON.parse(line) as CapturedLog); } catch { this.lines.push({ level: "info", msg: line }); } }); }
  /** restores the normal sink (call it in after() / afterEach()) */
  restore(): void { resetLogging(); }
  assertLogged(level: string, msg: string | RegExp, fields: Record<string, unknown> = {}): CapturedLog {
    const hit = this.lines.find((l) => l.level === level && (msg instanceof RegExp ? msg.test(l.msg) : l.msg === msg) && Object.entries(fields).every(([k, v]) => l[k] === v));
    if (!hit) throw new PsoAssertionError({ message: `expected a "${level}" log line ${msg instanceof RegExp ? `matching ${msg}` : JSON.stringify(msg)}`, expected: { level, msg: String(msg), ...fields }, actual: this.lines.slice(-10).map((l) => `${l.level} ${l.msg}`), operator: "logged", stackStart: this.assertLogged });
    return hit;
  }
  /** no captured line contains the text (a secret, a token, a password) */
  assertNotLogged(text: string): void {
    const hit = this.lines.find((l) => JSON.stringify(l).includes(text));
    if (hit) throw new PsoAssertionError({ message: "a log line contains a value that must never be logged", expected: "no occurrence", actual: `${hit.level} ${hit.msg}`, operator: "notLogged" });
  }
}
export const captureLogs = (): LogCapture => new LogCapture();

const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;

/** The response carries a correlation id (X-Correlation-ID), optionally the expected one. Returns it. */
export function assertCorrelationId(headers: Headers | Record<string, string | undefined>, expected?: string): string {
  const v = typeof (headers as Headers).get === "function" ? (headers as Headers).get("x-correlation-id") : (headers as Record<string, string | undefined>)["x-correlation-id"];
  if (!v || (expected !== undefined && v !== expected)) throw new PsoAssertionError({ message: "the response does not carry the expected correlation id", expected: expected ?? "an X-Correlation-ID header", actual: v ?? "(missing)", operator: "correlation" });
  return v;
}

/** A W3C traceparent value is well formed (and continues the given trace id). */
export function assertTraceparent(value: string | undefined, traceId?: string): void {
  if (!value || !TRACEPARENT.test(value) || (traceId !== undefined && value.split("-")[1] !== traceId)) throw new PsoAssertionError({ message: "not the expected W3C traceparent", expected: traceId ? `00-${traceId}-<span>-<flags>` : "00-<32 hex>-<16 hex>-<2 hex>", actual: value ?? "(missing)", operator: "traceparent" });
}
