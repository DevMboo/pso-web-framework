import { test } from "node:test";
import assert from "node:assert/strict";
import { currentDispatchTrace, DispatchRuntime, DEFAULT_SETTINGS, EventRegistry, parseEnvelope, type DispatchSpan, type DispatchTracer } from "../src/index.ts";
import { MemoryAdapter } from "../src/testing.ts";

// Producer and consumer spans of the Node runtime (see src/tracing.ts). The tracer here collects finished spans in memory; the OTLP export
// of the same records through the official OpenTelemetry SDK is covered by packages/cli/test/dispatch-otel.test.ts.

const settings = (o: Partial<typeof DEFAULT_SETTINGS> = {}) => ({ source: "users-service", ...DEFAULT_SETTINGS, retry: { enabled: true, maxAttempts: 3, initialDelayMs: 1, maxDelayMs: 4, multiplier: 2 }, ...o });
function runtime(o: { tracer?: DispatchTracer; settings?: ReturnType<typeof settings> } = {}) {
  const registry = new EventRegistry();
  registry.add({ name: "users.created", version: 1, channel: "users.events", schema: { type: "object", required: ["userId"], properties: { userId: { type: "string" } } } });
  registry.add({ name: "mail.requested", version: 1, channel: "mail.events" });
  const adapter = new MemoryAdapter();
  const rt = new DispatchRuntime({ settings: o.settings ?? settings(), adapter, registry, sleep: async () => undefined, ...(o.tracer ? { tracer: o.tracer } : {}) });
  return { rt, adapter };
}
const collector = (current?: () => { traceparent: string; tracestate?: string } | undefined) => {
  const spans: DispatchSpan[] = [];
  const tracer: DispatchTracer = { export: (s) => { spans.push(s); }, ...(current ? { current } : {}) };
  return { spans, tracer };
};
const until = async (f: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 5)); } };
const sent = (a: MemoryAdapter, ch = "users.events", i = 0) => parseEnvelope(a.log.get(ch)![i]!.body);
const TP = /^00-([0-9a-f]{32})-([0-9a-f]{16})-(0[01])$/;

test("without a tracer nothing changes: no span, no trace field unless the application passes one, which travels unchanged", async () => {
  const { rt, adapter } = runtime();
  await rt.start();
  await rt.publish("users.created", { userId: "1" });
  assert.equal(sent(adapter).trace, undefined);
  const trace = { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", tracestate: "vendor=x" };
  await rt.publish("users.created", { userId: "2" }, { trace });
  assert.deepEqual(sent(adapter, "users.events", 1).trace, trace);
  await rt.stop();
});

test("publish: one PRODUCER span named and attributed like the other runtimes; the envelope carries exactly that span", async () => {
  const { spans, tracer } = collector();
  const { rt, adapter } = runtime({ tracer });
  await rt.start();
  await rt.publish("users.created", { userId: "secret-user-42" }, { correlationId: "corr-secret" });
  const [p] = spans;
  assert.ok(p && spans.length === 1);
  assert.equal(p.name, "users.events publish");
  assert.equal(p.kind, "producer");
  assert.deepEqual(p.attributes, { "messaging.system": "pso-dispatch", "messaging.operation.type": "publish", "messaging.destination.name": "users.events", "pso.event.type": "users.created" });
  assert.equal(p.parentSpanId, undefined, "no current context: a new trace starts here");
  assert.equal(p.error, false);
  const env = sent(adapter);
  assert.equal(env.trace!.traceparent, `00-${p.traceId}-${p.spanId}-01`, "the consumer will continue THIS span");
  assert.ok(!JSON.stringify(spans).includes("secret"), "payload and metadata values never become span data");
  await rt.stop();
});

test("publish parent: an explicit trace wins (tracestate kept), else the host's current context (the HTTP request)", async () => {
  const request = { traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" };
  const { spans, tracer } = collector(() => request);
  const { rt, adapter } = runtime({ tracer });
  await rt.start();
  await rt.publish("users.created", { userId: "1" });
  assert.equal(spans[0]!.traceId, "0af7651916cd43dd8448eb211c80319c");
  assert.equal(spans[0]!.parentSpanId, "b7ad6b7169203331", "child of the request span");
  assert.equal(spans[0]!.remoteParent, false);
  const explicit = { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", tracestate: "vendor=x" };
  await rt.publish("users.created", { userId: "2" }, { trace: explicit });
  const p = spans[1]!;
  assert.deepEqual([p.traceId, p.parentSpanId, p.remoteParent], ["4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7", true]);
  assert.deepEqual(sent(adapter, "users.events", 1).trace, { traceparent: `00-4bf92f3577b34da6a3ce929d0e0e4736-${p.spanId}-01`, tracestate: "vendor=x" });
  await rt.stop();
});

test("an unsampled parent is propagated with its flags but not recorded; an invalid one starts a new trace", async () => {
  const { spans, tracer } = collector();
  const { rt, adapter } = runtime({ tracer });
  await rt.start();
  await rt.publish("users.created", { userId: "1" }, { trace: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00" } });
  assert.equal(spans.length, 0);
  const m = TP.exec(sent(adapter).trace!.traceparent)!;
  assert.deepEqual([m[1], m[3]], ["4bf92f3577b34da6a3ce929d0e0e4736", "00"]);
  assert.notEqual(m[2], "00f067aa0ba902b7", "a span of its own, even when not recorded");
  await rt.publish("users.created", { userId: "2" }, { trace: { traceparent: `00-${"0".repeat(32)}-00f067aa0ba902b7-01` } });
  assert.notEqual(spans[0]!.traceId, "0".repeat(32));
  assert.equal(spans[0]!.parentSpanId, undefined);
  await rt.stop();
});

test("a failed publication ends its span as an error with the error code only", async () => {
  const { spans, tracer } = collector();
  const { rt, adapter } = runtime({ tracer });
  await rt.start();
  await assert.rejects(rt.publish("users.created", { userId: 5 }));
  assert.equal(spans[0]!.error, true);
  assert.equal(spans[0]!.attributes["error.type"], "PSO_DISPATCH_SCHEMA");
  adapter.failPublish = new Error("broker said: secret-detail");
  await assert.rejects(rt.publish("users.created", { userId: "1" }));
  assert.equal(spans[1]!.attributes["error.type"], "PSO_DISPATCH_PUBLISH_FAILED");
  assert.ok(!JSON.stringify(spans).includes("secret-detail"));
  await assert.rejects(rt.publish("nope.event", {}));
  assert.equal(spans[2]!.name, "unknown publish");
  await rt.stop();
});

test("consume: one CONSUMER span per attempt, child of the producer span; retries and the final dead letter are recorded", async () => {
  const { spans, tracer } = collector();
  const { rt, adapter } = runtime({ tracer });
  let calls = 0;
  rt.registerFunction("users.created", () => { calls++; throw new TypeError("handler said: secret-detail"); }, { group: "billing" });
  await rt.start();
  await rt.publish("users.created", { userId: "1" });
  await until(() => (adapter.log.get("users.events.dlq")?.length ?? 0) === 1 && spans.filter((s) => s.kind === "consumer").length === 3);
  const producer = spans.find((s) => s.kind === "producer")!;
  const consumers = spans.filter((s) => s.kind === "consumer");
  assert.equal(calls, 3);
  for (const [i, c] of consumers.entries()) {
    assert.equal(c.name, "users.events process");
    assert.deepEqual([c.traceId, c.parentSpanId, c.remoteParent], [producer.traceId, producer.spanId, true]);
    assert.equal(c.error, true);
    assert.deepEqual(c.attributes, { "messaging.system": "pso-dispatch", "messaging.operation.type": "process", "messaging.destination.name": "users.events", "messaging.consumer.group.name": "billing", "messaging.message.id": sent(adapter).id, "pso.event.type": "users.created", "pso.dispatch.attempt": i + 1, "error.type": "TypeError", "pso.dispatch.outcome": i < 2 ? "retry" : "dead_letter" });
  }
  assert.equal(new Set(consumers.map((c) => c.spanId)).size, 3, "each attempt is its own span");
  assert.ok(!JSON.stringify(spans).includes("secret-detail"), "exception messages never become span data");
  await rt.stop();
});

test("consume: success is recorded; a message without trace starts a new trace; dead-letter disabled is reported as dropped", async () => {
  const { spans, tracer } = collector();
  const { rt, adapter } = runtime({ tracer, settings: settings({ deadLetter: { enabled: false }, retry: { enabled: false, maxAttempts: 1, initialDelayMs: 1, maxDelayMs: 1, multiplier: 1 } }) });
  let fail = false;
  rt.registerFunction("users.created", () => { if (fail) throw new Error("x"); });
  await rt.start();
  // published by an older publisher (no trace field) straight to the transport
  const plain = runtime();
  await plain.rt.start();
  await plain.rt.publish("users.created", { userId: "1" });
  await adapter.publishRaw("users.events", plain.adapter.log.get("users.events")![0]!.body);
  await until(() => spans.length === 1);
  assert.deepEqual([spans[0]!.kind, spans[0]!.parentSpanId, spans[0]!.error, spans[0]!.attributes["pso.dispatch.outcome"]], ["consumer", undefined, false, "ack"]);
  fail = true;
  await rt.publish("users.created", { userId: "2" });
  await until(() => spans.length === 3);
  assert.equal(spans[2]!.attributes["pso.dispatch.outcome"], "dropped");
  await rt.stop(); await plain.rt.stop();
});

test("an event published by a handler continues the consumer span (and the handler sees it as the current dispatch context)", async () => {
  const { spans, tracer } = collector(() => ({ traceparent: "00-11111111111111111111111111111111-2222222222222222-01" }));
  const { rt, adapter } = runtime({ tracer });
  let inside: string | undefined;
  rt.registerFunction("users.created", async () => { inside = currentDispatchTrace()?.traceparent; await rt.publish("mail.requested", { to: "x" }); });
  await rt.start();
  await rt.publish("users.created", { userId: "1" });
  await until(() => spans.length === 3);
  const [first, consumer] = [spans[0]!, spans.find((s) => s.kind === "consumer")!];
  const second = spans.filter((s) => s.kind === "producer")[1]!;
  assert.equal(consumer.parentSpanId, first.spanId);
  assert.deepEqual([second.name, second.traceId, second.parentSpanId, second.remoteParent], ["mail.events publish", first.traceId, consumer.spanId, false], "not the host's context: the consumer span is closer");
  assert.equal(inside, `00-${consumer.traceId}-${consumer.spanId}-01`);
  assert.equal(sent(adapter, "mail.events").trace!.traceparent, `00-${first.traceId}-${second.spanId}-01`);
  assert.equal(currentDispatchTrace(), undefined, "outside a handler there is no dispatch context");
  await rt.stop();
});

test("a tracer that throws never changes delivery; useTracer() switches tracing on and off", async () => {
  const broken: DispatchTracer = { current: () => { throw new Error("tracer down"); }, export: () => { throw new Error("tracer down"); } };
  const { rt, adapter } = runtime({ tracer: broken });
  const got: unknown[] = [];
  rt.registerFunction("users.created", (p) => { got.push(p); });
  await rt.start();
  await rt.publish("users.created", { userId: "1" });
  await until(() => got.length === 1);
  assert.equal(rt.metrics().consumed, 1);
  assert.equal(sent(adapter).trace, undefined, "the producer span could not be opened: published untraced");
  const { spans, tracer } = collector();
  rt.useTracer(tracer);
  await rt.publish("users.created", { userId: "2" });
  await until(() => spans.length === 2);
  rt.useTracer(undefined);
  await rt.publish("users.created", { userId: "3" });
  await until(() => got.length === 3);
  assert.equal(spans.length, 2);
  assert.equal(sent(adapter, "users.events", 2).trace, undefined);
  await rt.stop();
});
