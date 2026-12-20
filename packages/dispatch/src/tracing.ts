import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type { DispatchEnvelope } from "./envelope.ts";

/**
 * W3C Trace Context through Dispatch, without a dependency on any tracing library: the OpenTelemetry export lives in the host (the
 * orchestrator in @pso/http hands its tracer to the runtime when trace export is on). The context travels in the envelope's optional
 * `trace` field, the same field and format the Java, .NET, PHP and Python runtimes read and write, so a trace continues across runtimes:
 *
 *  - publish: one PRODUCER span `<channel> publish`; the envelope carries THAT span's traceparent (the tracestate of its parent is kept).
 *    Its parent is, in this order: the `trace` the application passed to publish(), the consumer span the call runs in (an event published
 *    by a handler), the host's current context (the HTTP request being handled), else a new trace;
 *  - consume: one CONSUMER span `<channel> process` per attempt, child of the envelope's context (a new trace when the message carries
 *    none, as messages of older publishers do), current while the handler runs.
 *
 * Span names and attribute names are the ones of the other PSO runtimes (OpenTelemetry messaging conventions). Payloads and metadata
 * values never become attributes. A tracing failure never changes delivery. Without a tracer nothing here runs: zero cost.
 */
export type TraceCarrier = NonNullable<DispatchEnvelope["trace"]>;

/** One finished span, ready to export (ids are chosen here: they already went out in the envelope). */
export interface DispatchSpan {
  name: string;
  kind: "producer" | "consumer";
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  /** the parent comes from another process (an envelope, a caller's header) */
  remoteParent: boolean;
  startMs: number;
  endMs: number;
  attributes: Record<string, string | number>;
  error: boolean;
}

export interface DispatchTracer {
  /** the trace context of the calling code outside dispatch (for example the HTTP request being handled); undefined when there is none */
  current?(): TraceCarrier | undefined;
  /** receives each finished, sampled span; must not throw (what it throws is ignored) */
  export(span: DispatchSpan): void;
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
interface Parsed { traceId: string; spanId: string; flags: string }
function parse(t: TraceCarrier | undefined): Parsed | undefined {
  const m = t ? TRACEPARENT.exec(t.traceparent) : null;
  if (!m || /^0+$/.test(m[1]!) || /^0+$/.test(m[2]!)) return undefined; // all-zero ids are invalid (W3C): a new trace starts
  return { traceId: m[1]!, spanId: m[2]!, flags: m[3]! };
}
const hex = (n: number): string => randomBytes(n).toString("hex");

const active = new AsyncLocalStorage<TraceCarrier>();
/** The context of the consumer span the calling code runs in (inside a dispatch handler); undefined elsewhere or without a tracer. */
export const currentDispatchTrace = (): TraceCarrier | undefined => active.getStore();

/** An open span: `carrier` is what the envelope (or a nested publication) carries; end() exports it once. */
export class OpenSpan {
  readonly carrier: TraceCarrier;
  readonly attributes: Record<string, string | number>;
  private failed = false;
  private ended = false;
  private readonly startMs = Date.now();
  private readonly ids: { traceId: string; spanId: string; parentSpanId?: string; sampled: boolean };
  private readonly tracer: DispatchTracer;
  private readonly name: string;
  private readonly kind: DispatchSpan["kind"];
  private readonly remoteParent: boolean;

  constructor(tracer: DispatchTracer, name: string, kind: DispatchSpan["kind"], parent: TraceCarrier | undefined, remoteParent: boolean, attributes: Record<string, string | number>) {
    this.tracer = tracer; this.name = name; this.kind = kind; this.remoteParent = remoteParent;
    const p = parse(parent);
    const spanId = hex(8);
    this.ids = p ? { traceId: p.traceId, spanId, parentSpanId: p.spanId, sampled: (parseInt(p.flags, 16) & 1) === 1 } : { traceId: hex(16), spanId, sampled: true };
    const flags = p ? p.flags : "01";
    this.carrier = { traceparent: `00-${this.ids.traceId}-${spanId}-${flags}`, ...(p && parent?.tracestate !== undefined ? { tracestate: parent.tracestate } : {}) };
    this.attributes = attributes;
  }

  /** Marks the span as failed with the error's TYPE only: messages may contain payload data. */
  fail(e: unknown): void {
    this.failed = true;
    this.attributes["error.type"] = e && typeof e === "object" && typeof (e as { code?: unknown }).code === "string" && (e as Error).name === "DispatchError" ? (e as { code: string }).code : e instanceof Error ? e.name : "error";
  }

  /** Runs fn with this span as the current dispatch context (a publish inside it becomes its child). */
  run<T>(fn: () => T): T { return active.run(this.carrier, fn); }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    if (!this.ids.sampled) return; // propagated (flags kept) but not recorded, as the caller decided
    try {
      this.tracer.export({ name: this.name, kind: this.kind, traceId: this.ids.traceId, spanId: this.ids.spanId, ...(this.ids.parentSpanId ? { parentSpanId: this.ids.parentSpanId } : {}), remoteParent: this.ids.parentSpanId ? this.remoteParent : false, startMs: this.startMs, endMs: Date.now(), attributes: { ...this.attributes }, error: this.failed });
    } catch { /* tracing never changes delivery */ }
  }
}

/** The PRODUCER span of a publication. Never throws: on any problem the publication goes on untraced. */
export function producerSpan(tracer: DispatchTracer, type: string, channel: string, explicit: TraceCarrier | undefined): OpenSpan | undefined {
  try {
    let parent = explicit, remote = !!explicit;
    if (!parent) parent = active.getStore();
    if (!parent) { parent = tracer.current?.(); remote = false; }
    return new OpenSpan(tracer, `${channel} publish`, "producer", parent, remote, { "messaging.system": "pso-dispatch", "messaging.operation.type": "publish", "messaging.destination.name": channel, "pso.event.type": type });
  } catch { return undefined; }
}

/** The CONSUMER span of one delivery attempt, child of the envelope's context. Never throws. */
export function consumerSpan(tracer: DispatchTracer, env: DispatchEnvelope, channel: string, group: string, attempt: number): OpenSpan | undefined {
  try {
    return new OpenSpan(tracer, `${channel} process`, "consumer", env.trace, true, { "messaging.system": "pso-dispatch", "messaging.operation.type": "process", "messaging.destination.name": channel, "messaging.consumer.group.name": group, "messaging.message.id": env.id, "pso.event.type": env.type, "pso.dispatch.attempt": attempt });
  } catch { return undefined; }
}
