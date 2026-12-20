import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DispatchRuntime, DEFAULT_SETTINGS, EventRegistry, loadDispatchConfig, parseEnvelope, type DispatchAdapter, type DispatchError, type DispatchSpan } from "../src/index.ts";
import { MemoryAdapter } from "../src/testing.ts";
import { attemptOf, delayFor, effectivePolicy, retryHeaders, retryNames, retryProblems, retryTiers, type RetryPolicy } from "../src/retry.ts";
import { RedisStreamsAdapter } from "../src/redis.ts";
import { RabbitMqAdapter } from "../src/rabbitmq.ts";
import { KafkaAdapter } from "../src/kafka.ts";
// @ts-expect-error plain ESM script shared with the Java tests
import { up, dockerAvailable } from "../../../support/scripts/dispatch-brokers.mjs";

/**
 * Broker-side delayed redelivery (dispatch.retry.mode "delayed"). The fixture cases are shared with every runtime; the broker tests run
 * against REAL Redis, RabbitMQ and Kafka (support/scripts/dispatch-brokers.mjs) and are skipped, never mocked, without Docker.
 */
const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, "../../../support/fixtures/contracts/dispatch/delayed-retry.json"), "utf8"));
const policyOf = (r: { enabled: boolean; maxAttempts: number; initialDelayMs: number; maxDelayMs: number; multiplier: number; delays?: string[] }): RetryPolicy => {
  const ms = (d: string) => { const m = /^(\d+)(ms|s|m|h)$/.exec(d)!; return Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] as "ms"]; };
  return { enabled: r.enabled, maxAttempts: r.maxAttempts, initialDelayMs: r.initialDelayMs, maxDelayMs: r.maxDelayMs, multiplier: r.multiplier, ...(r.delays ? { delaysMs: r.delays.map(ms) } : {}) };
};

test("fixture: topology names are the ones every runtime uses", () => {
  for (const n of FIXTURE.names) {
    assert.equal(retryNames.redisDelayed(n.channel, n.group), n.redis.delayed);
    assert.equal(retryNames.redisStream(n.channel, n.group), n.redis.stream);
    assert.equal(`${n.rabbitmqPrefix}${n.channel}.${n.group}`, n.rabbitmq.queue);
    assert.equal(retryNames.rabbitQueue(n.rabbitmq.queue, n.delayMs), n.rabbitmq.retryQueue);
    assert.equal(retryNames.kafkaTopic(n.channel, n.group, n.delayMs), n.kafka.topic);
    assert.equal(retryNames.kafkaGroup(n.group), n.kafka.consumerGroup);
  }
});

test("fixture: delays after each attempt and the tiers of a policy", () => {
  for (const c of FIXTURE.schedules) {
    const p = policyOf(c.retry);
    const max = c.retry.enabled ? c.retry.maxAttempts : 1;
    assert.deepEqual(Array.from({ length: max - 1 }, (_, i) => delayFor(p, i + 1)), c.delaysAfterAttempt, c.name);
    assert.deepEqual(retryTiers(p), c.tiers, c.name);
  }
});

test("fixture: the attempt a delivery runs comes from x-pso-attempt only for its own group, capped at maxAttempts", () => {
  for (const c of FIXTURE.attempts) assert.equal(attemptOf(c.headers, c.group, c.maxAttempts), c.attempt, JSON.stringify(c));
});

test("fixture: a scheduled retry keeps the original headers (signature included) and drops the broker's dead-letter bookkeeping", () => {
  for (const c of FIXTURE.retryHeaders) assert.deepEqual(retryHeaders(c.original, c.channel, c.group, c.nextAttempt, c.nowMs, c.delayMs), c.scheduled);
});

test("fixture: configuration accepted and refused (pso.config.json dispatch.retry.*)", () => {
  const load = (retry: Record<string, unknown>) => {
    const dir = mkdtempSync(join(tmpdir(), "pso-dr-"));
    writeFileSync(join(dir, "pso.config.json"), JSON.stringify({ dispatch: { enabled: false, retry } }));
    return loadDispatchConfig({ projectDir: dir, source: "svc", env: {} });
  };
  for (const v of FIXTURE.config.valid) {
    const c = load(v);
    assert.equal(c.settings.retry.mode ?? "inline", v.mode);
    if (v.delays) assert.equal(c.settings.retry.delaysMs?.length, v.delays.length);
  }
  for (const v of FIXTURE.config.invalid) {
    const { reason, ...retry } = v;
    assert.throws(() => load(retry), (e: DispatchError) => /PSO_DISPATCH_RETRY|PSO_CONFIG|enum|one of/.test(e.message), reason);
  }
  // the same environment variables as the native runtimes
  const fromEnv = loadDispatchConfig({ projectDir: mkdtempSync(join(tmpdir(), "pso-dr-")), source: "svc", env: { PSO_DISPATCH_RETRY_MODE: "delayed", PSO_DISPATCH_RETRY_DELAYS: "5s,1m" } });
  assert.deepEqual([fromEnv.settings.retry.mode, fromEnv.settings.retry.delaysMs], ["delayed", [5000, 60000]]);
  // the default stays the in-process retry every earlier version had
  const d = load({});
  assert.equal(d.settings.retry.mode, undefined);
  assert.equal(d.settings.retry.delaysMs, undefined);
});

test("policy problems and per-consumer overrides", () => {
  const base = { ...DEFAULT_SETTINGS.retry };
  assert.deepEqual(retryProblems(base), []);
  assert.equal(retryProblems({ ...base, mode: "delayed", delaysMs: [50] }).length, 1);
  const o = effectivePolicy(base, { mode: "delayed", delays: ["5s", 1500], maxAttempts: 4 });
  assert.deepEqual([o.mode, o.delaysMs, o.maxAttempts], ["delayed", [5000, 1500], 4]);
  assert.equal(retryProblems(effectivePolicy(base, { delays: ["soon"] })).length, 1);
});

const registry = (channel: string) => { const r = new EventRegistry(); r.add({ name: "t.event", version: 1, channel, key: "k", schema: { type: "object", required: ["n"], properties: { n: { type: "integer" }, k: { type: "string" } } } }); return r; };

test("a transport without delayed redelivery refuses the delayed mode at start (never faked); inline is unaffected", async () => {
  const settings = { source: "svc", ...DEFAULT_SETTINGS, retry: { ...DEFAULT_SETTINGS.retry, mode: "delayed" as const } };
  const rt = new DispatchRuntime({ settings, adapter: new MemoryAdapter(), registry: registry("c") });
  rt.registerFunction("t.event", () => undefined);
  await assert.rejects(rt.start(), (e: DispatchError) => e.code === "PSO_DISPATCH_RETRY_MODE");
  const inline = new DispatchRuntime({ settings: { source: "svc", ...DEFAULT_SETTINGS }, adapter: new MemoryAdapter(), registry: registry("c") });
  inline.registerFunction("t.event", () => undefined);
  await inline.start(); await inline.stop();
});

test("consumers of one group must agree on the retry policy", async () => {
  const rt = new DispatchRuntime({ settings: { source: "svc", ...DEFAULT_SETTINGS }, adapter: new MemoryAdapter(), registry: registry("c") });
  rt.registerFunction("t.event", () => undefined, { group: "g", retry: { mode: "delayed" } });
  rt.registerFunction("t.event", () => undefined, { group: "g" });
  await assert.rejects(rt.start(), (e: DispatchError) => e.code === "PSO_DISPATCH_RETRY");
});

// ---------------------------------------------------------------------------------------------------------------- real brokers
let env: Record<string, string> | undefined;
let skip: string | false = false;
before(async () => {
  if (process.env["PSO_TEST_REDIS_URL"]) { env = process.env as Record<string, string>; return; }
  if (!dockerAvailable()) { skip = "no Docker engine: real broker tests not run"; return; }
  try { env = await up(); } catch (e) { skip = `brokers unavailable: ${(e as Error).message}`; }
});
const opened: DispatchAdapter[] = [];
after(async () => { for (const a of opened.splice(0)) await a.close().catch(() => undefined); });

type Provider = "redis" | "rabbitmq" | "kafka";
const rnd = () => randomBytes(4).toString("hex");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 60_000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error("timeout waiting for condition"); await sleep(25); } };
function adapterFor(p: Provider): DispatchAdapter {
  const e = env!;
  const a = p === "redis" ? new RedisStreamsAdapter({ url: e["PSO_TEST_REDIS_URL"]!, maxLength: 10000, minIdleMs: 60_000, blockMs: 300, streamCreation: "auto" })
    : p === "rabbitmq" ? new RabbitMqAdapter({ url: e["PSO_TEST_RABBITMQ_URL"]!, exchangePrefix: "pso.test." })
      : new KafkaAdapter({ brokers: [e["PSO_TEST_KAFKA_BROKERS"]!], clientId: `pso-dr-${rnd()}`, topicCreation: "auto", partitions: 1, replicationFactor: 1, ssl: false });
  opened.push(a);
  return a;
}
const delayedSettings = (delays: number[], maxAttempts = 3) => ({ source: "svc-service", ...DEFAULT_SETTINGS, retry: { enabled: true, maxAttempts, initialDelayMs: 20, maxDelayMs: 50, multiplier: 2, mode: "delayed" as const, delaysMs: delays }, shutdownTimeoutMs: 5000 });
function runtime(p: Provider, channel: string, settings: ReturnType<typeof delayedSettings> | (typeof DEFAULT_SETTINGS & { source: string }), spans?: DispatchSpan[]) {
  const adapter = adapterFor(p);
  return new DispatchRuntime({ settings, adapter, registry: registry(channel), ...(spans ? { tracer: { export: (s: DispatchSpan) => { spans.push(s); } } } : {}) });
}
async function watchDlq(p: Provider, channel: string) {
  const w = adapterFor(p); await w.connect();
  const seen: Array<{ headers: Record<string, string>; body: Buffer }> = [];
  await w.subscribe({ channel: `${channel}.dlq`, group: `w-${rnd()}`, concurrency: 1, batchSize: 5, onMessage: async (d) => { seen.push({ headers: d.headers, body: d.body }); await d.ack(); } });
  return seen;
}

for (const p of ["redis", "rabbitmq", "kafka"] as Provider[]) {
  test(`[${p}] delayed: a failing message comes back after the delay while the consumer keeps handling others; attempts 1,2,3 then the dead letter`, { skip, timeout: 180_000 }, async () => {
    const ch = `dr-${rnd()}`, g = `g-${rnd()}`, DELAY = 1000;
    const spans: DispatchSpan[] = [];
    const rt = runtime(p, ch, delayedSettings([DELAY]), spans);
    const seen: Array<{ n: number; attempt: number; at: number }> = [];
    rt.registerFunction("t.event", (payload, c) => { const n = (payload as { n: number }).n; seen.push({ n, attempt: c.attempt, at: Date.now() }); if (n === 1) throw new Error("always"); }, { group: g });
    const dlq = await watchDlq(p, ch);
    await rt.start();
    if (p === "kafka") await sleep(3000); // the consumer groups join before the first message
    const pub = await rt.publish("t.event", { n: 1, k: "a" });
    await until(() => seen.some((s) => s.n === 1));
    await rt.publish("t.event", { n: 2, k: "a" }); // same key: inline retries would hold it behind the failing one
    await until(() => seen.filter((s) => s.n === 1).length === 3, 120_000);
    await until(() => dlq.length === 1, 60_000);
    const fails = seen.filter((s) => s.n === 1);
    assert.deepEqual(fails.map((s) => s.attempt), [1, 2, 3]);
    for (let i = 1; i < 3; i++) {
      const gap = fails[i]!.at - fails[i - 1]!.at;
      assert.ok(gap >= DELAY - 100, `attempt ${i + 1} came after ${gap}ms, before the ${DELAY}ms delay`);
      assert.ok(gap < 30_000, `attempt ${i + 1} took ${gap}ms`);
    }
    const ok = seen.find((s) => s.n === 2)!;
    assert.ok(ok && ok.at < fails[1]!.at, "the other message was handled while the failing one waited in the broker");
    assert.equal(ok.attempt, 1);
    // the dead letter: today's format, the original bytes and the real attempt count
    assert.equal(dlq[0]!.headers["x-pso-attempts"], "3");
    assert.match(dlq[0]!.headers["x-pso-reason"]!, /handler-failed:Error/);
    assert.equal(dlq[0]!.headers["x-pso-group"], g);
    assert.equal(dlq[0]!.headers["x-pso-original-channel"], ch);
    const dead = parseEnvelope(dlq[0]!.body);
    assert.equal(dead.id, pub.id, "the event id never changes");
    await until(() => rt.metrics().deadLettered === 1, 10_000);
    const m = rt.metrics();
    assert.deepEqual([m.failed, m.retried, m.consumed], [3, 2, 1]);
    // one consumer span per attempt, all in the trace the envelope carries
    await until(() => spans.filter((s) => s.attributes["messaging.message.id"] === pub.id).length === 3, 10_000); // the last span ends once the dead letter is written
    const failSpans = spans.filter((s) => s.attributes["messaging.message.id"] === pub.id);
    assert.deepEqual(failSpans.map((s) => s.attributes["pso.dispatch.attempt"]).sort(), [1, 2, 3]);
    assert.equal(new Set(failSpans.map((s) => s.traceId)).size, 1);
    assert.deepEqual(failSpans.map((s) => s.attributes["pso.dispatch.outcome"]).sort(), ["dead_letter", "retry", "retry"]);
    await rt.stop();
  });

  test(`[${p}] delayed: a scheduled retry survives a consumer restart`, { skip, timeout: 180_000 }, async () => {
    const ch = `dr-${rnd()}`, g = `g-${rnd()}`, DELAY = 2000;
    const a = runtime(p, ch, delayedSettings([DELAY]));
    a.registerFunction("t.event", () => { throw new Error("first"); }, { group: g });
    await a.start();
    if (p === "kafka") await sleep(3000);
    await a.publish("t.event", { n: 7, k: "a" });
    await until(() => a.metrics().retried === 1);
    const scheduledAt = Date.now();
    await a.stop(); // nothing of this consumer is left: the retry is held by the broker
    const b = runtime(p, ch, delayedSettings([DELAY]));
    const got: Array<{ attempt: number; at: number }> = [];
    b.registerFunction("t.event", (_p, c) => { got.push({ attempt: c.attempt, at: Date.now() }); }, { group: g });
    await b.start();
    await until(() => got.length === 1, 120_000);
    assert.equal(got[0]!.attempt, 2);
    assert.ok(got[0]!.at - scheduledAt >= DELAY - 300, "not before it was due");
    await until(() => b.metrics().consumed === 1, 10_000);
    await sleep(1500);
    assert.equal(got.length, 1, "handled once");
    await b.stop();
  });

  test(`[${p}] inline (the default) is unchanged: in-process retries, nothing is scheduled`, { skip, timeout: 120_000 }, async () => {
    const ch = `dr-${rnd()}`, g = `g-${rnd()}`;
    const rt = runtime(p, ch, { source: "svc-service", ...DEFAULT_SETTINGS, retry: { enabled: true, maxAttempts: 3, initialDelayMs: 20, maxDelayMs: 50, multiplier: 2 }, shutdownTimeoutMs: 5000 });
    const attempts: number[] = [];
    rt.registerFunction("t.event", (_p, c) => { attempts.push(c.attempt); if (c.attempt < 3) throw new Error("transient"); }, { group: g });
    await rt.start();
    await rt.publish("t.event", { n: 1, k: "a" });
    await until(() => rt.metrics().consumed === 1);
    assert.deepEqual(attempts, [1, 2, 3]);
    assert.equal(rt.metrics().retried, 2);
    if (p === "redis") {
      const { connectRedis } = await import("../src/redis.ts");
      const r = await connectRedis(env!["PSO_TEST_REDIS_URL"]!);
      assert.equal(await r.exists(retryNames.redisStream(ch, g), retryNames.redisDelayed(ch, g)), 0, "no retry topology in inline mode");
      r.disconnect();
    }
    await rt.stop();
  });
}
