import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { BacklogSampler, DispatchRuntime, DEFAULT_SETTINGS, EventRegistry, hasBacklogProbe, loadDispatchConfig, type BacklogProbe, type BacklogSnapshot, type DispatchAdapter } from "../src/index.ts";
import { RedisStreamsAdapter } from "../src/redis.ts";
import { RabbitMqAdapter } from "../src/rabbitmq.ts";
import { KafkaAdapter } from "../src/kafka.ts";
// @ts-expect-error plain ESM script shared with the Java tests
import { up, dockerAvailable } from "../../../support/scripts/dispatch-brokers.mjs";

/**
 * Consumer lag and dead-letter depth read from REAL brokers (Redis 7, RabbitMQ 3.13, Kafka 3.8 started by dispatch-brokers.mjs):
 * the lag grows while the consumer group is stopped and shrinks to zero once a consumer of the group runs again, and a message whose
 * handler always fails ends in <channel>.dlq, which the depth counts. Skipped (reported, never mocked) without Docker.
 */
let env: Record<string, string> | undefined;
let skip: string | false = false;
before(async () => {
  if (process.env["PSO_TEST_REDIS_URL"]) { env = process.env as Record<string, string>; return; }
  if (!dockerAvailable()) { skip = "no Docker engine: real broker tests not run"; return; }
  try { env = await up(); } catch (e) { skip = `brokers unavailable: ${(e as Error).message}`; }
});
const opened: DispatchRuntime[] = [];
after(async () => { for (const r of opened.splice(0)) await r.stop().catch(() => undefined); });

const rnd = () => randomBytes(4).toString("hex");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (f: () => boolean | Promise<boolean>, ms = 60_000, what = "condition") => { const end = Date.now() + ms; while (!(await f())) { if (Date.now() > end) throw new Error(`timeout waiting for ${what}`); await sleep(100); } };

type P = "redis" | "rabbitmq" | "kafka";
function adapter(p: P): DispatchAdapter {
  const e = env!;
  switch (p) {
    case "redis": return new RedisStreamsAdapter({ url: e["PSO_TEST_REDIS_URL"]!, maxLength: 10000, minIdleMs: 60_000, blockMs: 300, streamCreation: "auto" });
    case "rabbitmq": return new RabbitMqAdapter({ url: e["PSO_TEST_RABBITMQ_URL"]!, exchangePrefix: "pso.test." });
    case "kafka": return new KafkaAdapter({ brokers: [e["PSO_TEST_KAFKA_BROKERS"]!], clientId: `pso-test-${rnd()}`, topicCreation: "auto", partitions: 2, replicationFactor: 1, ssl: false });
  }
}
function runtime(p: P, channel: string, consume?: { group: string; handler: (payload: { n: number; poison?: boolean }) => void }): DispatchRuntime {
  const registry = new EventRegistry();
  registry.add({ name: "backlog.tested", version: 1, channel });
  const rt = new DispatchRuntime({ settings: { source: "backlog-test", ...DEFAULT_SETTINGS, retry: { enabled: true, maxAttempts: 2, initialDelayMs: 10, maxDelayMs: 10, multiplier: 1 } }, adapter: adapter(p), registry });
  if (consume) rt.registerFunction("backlog.tested", (payload) => consume.handler(payload as { n: number; poison?: boolean }), { group: consume.group });
  opened.push(rt);
  return rt;
}
const row = (s: BacklogSnapshot | undefined, channel: string, group: string) => s?.consumers.find((c) => c.channel === channel && c.group === group);
const depth = (s: BacklogSnapshot | undefined, channel: string) => s?.deadLetters.find((d) => d.channel === channel)?.depth;

for (const p of ["redis", "rabbitmq", "kafka"] as const) {
  test(`${p}: consumer lag grows while the group is stopped, returns to zero when it consumes again, and dead-letter depth counts a poison message`, { timeout: 240_000 }, async (t) => {
    if (skip) return t.skip(skip);
    const channel = `bl-${p}-${rnd()}.events`, group = `g-${rnd()}`;
    const handled: number[] = [];
    const handler = (x: { n: number; poison?: boolean }) => { if (x.poison) throw new TypeError("poison"); handled.push(x.n); };

    // the consumer group exists and is caught up
    const first = runtime(p, channel, { group, handler });
    await first.start();
    const producer = runtime(p, channel);
    await producer.start(); // connects; it consumes nothing
    assert.ok(hasBacklogProbe(producer.adapter), `${p} adapter answers backlog questions`);
    const sampler = new BacklogSampler(producer.adapter as DispatchAdapter & BacklogProbe, first.consumerTargets(), { intervalMs: 60_000, timeoutMs: 10_000 });
    assert.deepEqual(first.consumerTargets(), [{ channel, group }]);
    await producer.publish("backlog.tested", { n: 0 });
    await until(() => handled.length === 1, 60_000, "first message handled");
    await until(async () => row(await sampler.sampleNow(), channel, group)?.lag === 0, 30_000, "lag 0 while caught up");
    let s = sampler.snapshot()!;
    assert.equal(s.provider, p);
    assert.equal(depth(s, channel), 0, "nothing dead-lettered yet");

    // the group stops consuming: everything published meanwhile is lag, read from the broker
    await first.stop();
    for (let n = 1; n <= 5; n++) await producer.publish("backlog.tested", { n });
    await until(async () => row(await sampler.sampleNow(), channel, group)?.lag === 5, 30_000, "lag 5 while stopped");
    s = sampler.snapshot()!;
    if (p === "redis") assert.equal(row(s, channel, group)!.pending, 0, "Redis also reports delivered-but-unacknowledged entries");
    else assert.equal(row(s, channel, group)!.pending, null, "pending is not reported by this broker");

    // a consumer of the same group comes back: the lag goes back to zero; a poison message ends in <channel>.dlq
    const second = runtime(p, channel, { group, handler });
    await second.start();
    await until(() => handled.length === 6, 90_000, "backlog consumed");
    await until(async () => row(await sampler.sampleNow(), channel, group)?.lag === 0, 30_000, "lag back to 0");
    await producer.publish("backlog.tested", { n: 99, poison: true });
    await until(() => second.metrics().deadLettered === 1, 60_000, "poison dead-lettered");
    await until(async () => depth(await sampler.sampleNow(), channel) === 1, 30_000, "dead-letter depth 1");
    s = sampler.snapshot()!;
    assert.equal(s.deadLetters[0]!.deadLetterChannel, `${channel}.dlq`);
    assert.equal(row(s, channel, group)!.lag, 0, "the poison message was consumed (and dead-lettered), not left behind");
    assert.ok(s.durationMs < 10_000 && !s.consumers.some((c) => c.error), "answered within the deadline");
    sampler.stop();
    await second.stop(); await producer.stop();
  });
}

test("an unreachable broker: every value is null with a reason, samples never pile up, and stop() ends the timer", { timeout: 30_000 }, async () => {
  let calls = 0;
  const never = new Promise<never>(() => undefined);
  const probe = { capabilities: { provider: "fake" }, consumerBacklog: () => { calls++; return never; }, deadLetterDepth: () => { calls++; return never; } } as unknown as DispatchAdapter & BacklogProbe;
  const sampler = new BacklogSampler(probe, [{ channel: "a", group: "g" }, { channel: "a", group: "g" }], { intervalMs: 1000, timeoutMs: 100 });
  const s = (await sampler.sampleNow())!;
  assert.deepEqual(s.consumers, [{ channel: "a", group: "g", lag: null, pending: null, error: "timeout" }], "duplicates are asked once; a timeout is null, never zero");
  assert.deepEqual(s.deadLetters, [{ channel: "a", deadLetterChannel: "a.dlq", depth: null, error: "timeout" }]);
  assert.equal(calls, 2);
  assert.equal(await sampler.sampleNow(), undefined, "the broker has not answered the earlier questions: this tick is skipped");
  assert.equal(calls, 2, "no new question was sent while the old ones are outstanding");
  sampler.stop();
});

test("a probe error is reported by its code or type only (never a message that could carry an address); a producer-only service has an empty sample", async () => {
  const probe = { capabilities: { provider: "fake" }, consumerBacklog: async () => { throw Object.assign(new Error("connect ECONNREFUSED redis://user:secret@host"), { code: "ECONNREFUSED" }); }, deadLetterDepth: async () => { throw new RangeError("redis://user:secret@host"); } } as unknown as DispatchAdapter & BacklogProbe;
  const s = (await new BacklogSampler(probe, [{ channel: "a", group: "g" }], { intervalMs: 1000, timeoutMs: 1000 }).sampleNow())!;
  assert.equal(s.consumers[0]!.error, "ECONNREFUSED");
  assert.equal(s.deadLetters[0]!.error, "RangeError");
  assert.ok(!JSON.stringify(s).includes("secret"));
  const off = new BacklogSampler(probe, [{ channel: "a", group: "g" }], { intervalMs: 1000, timeoutMs: 1000 }, false);
  assert.deepEqual((await off.sampleNow())!.deadLetters, [], "dead letters off: no depth is asked");
  const producerOnly = new BacklogSampler(probe, [], { intervalMs: 1000, timeoutMs: 1000 });
  producerOnly.start();
  assert.deepEqual({ ...producerOnly.snapshot()!, sampledAt: "x" }, { provider: "fake", sampledAt: "x", durationMs: 0, intervalMs: 1000, consumers: [], deadLetters: [] });
  producerOnly.stop();
});

test("configuration: dispatch.observability.backlogInterval / backlogTimeout (defaults 15s / 2s, 0s turns sampling off, bounds checked)", () => {
  const load = (extra: Record<string, string>) => loadDispatchConfig({ projectDir: "/nonexistent", source: "svc", env: { PSO_DISPATCH_ENABLED: "true", PSO_DISPATCH_PROVIDER: "redis", PSO_DISPATCH_REDIS_URL: "redis://127.0.0.1:6379", ...extra } });
  assert.deepEqual(load({}).backlog, { intervalMs: 15_000, timeoutMs: 2000 });
  assert.deepEqual(load({ PSO_DISPATCH_BACKLOG_INTERVAL: "0s" }).backlog, { intervalMs: 0, timeoutMs: 2000 });
  assert.deepEqual(load({ PSO_DISPATCH_BACKLOG_INTERVAL: "1s" }).backlog, { intervalMs: 1000, timeoutMs: 1000 }, "a short interval brings the default deadline down with it");
  assert.deepEqual(load({ PSO_DISPATCH_BACKLOG_INTERVAL: "1m", PSO_DISPATCH_BACKLOG_TIMEOUT: "5s" }).backlog, { intervalMs: 60_000, timeoutMs: 5000 });
  assert.throws(() => load({ PSO_DISPATCH_BACKLOG_INTERVAL: "100ms" }), /backlogInterval must be 0s \(off\) or between 1s and 1h/);
  assert.throws(() => load({ PSO_DISPATCH_BACKLOG_INTERVAL: "2s", PSO_DISPATCH_BACKLOG_TIMEOUT: "5s" }), /backlogTimeout must be between 100ms and 30s/);
});
