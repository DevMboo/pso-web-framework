import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS, DispatchRuntime, EventRegistry, MemoryIdempotencyStore, loadDispatchConfig, type DispatchAdapter, type PublishOptions } from "../src/index.ts";
import { handOver } from "../src/adapter.ts";
import { MemoryAdapter } from "../src/testing.ts";
import { RedisStreamsAdapter } from "../src/redis.ts";
import { RabbitMqAdapter } from "../src/rabbitmq.ts";
import { cuttable } from "./cuttable.ts";
// @ts-expect-error plain ESM script shared with the Java tests
import { up, dockerAvailable } from "../../../support/scripts/dispatch-brokers.mjs";

/**
 * publish() never waits for a broker without a limit. What the caller is told is what is true: PSO_DISPATCH_UNAVAILABLE = not sent and
 * never will be; PSO_DISPATCH_TIMEOUT = sent, not confirmed, so it may be delivered.
 */
const until = async (f: () => boolean, ms = 30_000): Promise<void> => { for (const end = Date.now() + ms; !f();) { if (Date.now() > end) throw new Error("timeout waiting for condition"); await new Promise((r) => setTimeout(r, 25)); } };
const rnd = (): string => randomBytes(4).toString("hex");
function runtime(adapter: DispatchAdapter, channel: string, publishTimeoutMs?: number, seen?: number[]): DispatchRuntime {
  const registry = new EventRegistry();
  registry.add({ name: "t.event", version: 1, channel });
  const rt = new DispatchRuntime({ settings: { source: "svc", ...DEFAULT_SETTINGS, ...(publishTimeoutMs === undefined ? {} : { publishTimeoutMs }) }, adapter, registry, idempotency: new MemoryIdempotencyStore(), log: () => undefined });
  if (seen) rt.registerFunction("t.event", (p) => { seen.push((p as { n: number }).n); }, { group: `g-${rnd()}` });
  return rt;
}
const refused = async (p: Promise<unknown>, code: string, atLeast: number, atMost: number): Promise<void> => {
  const t = Date.now();
  await assert.rejects(p, (e: { code?: string; name?: string; message: string }) => { assert.deepEqual([e.name, e.code], ["DispatchError", code], e.message); return true; });
  const took = Date.now() - t;
  assert.ok(took >= atLeast - 30 && took <= atMost, `answered after ${took} ms`);
};
class Silent extends MemoryAdapter {
  readonly mode: "waiting" | "sent" | "silent";
  resume: () => void = () => undefined;
  constructor(mode: "waiting" | "sent" | "silent") { super(); this.mode = mode; }
  override async publishRaw(channel: string, body: Buffer, o: PublishOptions = {}, id?: string): Promise<Awaited<ReturnType<MemoryAdapter["publishRaw"]>>> {
    if (this.mode !== "silent" && o.handover) o.handover.waiting = true;
    if (this.mode === "sent") handOver(o);
    await new Promise<void>((ok) => { this.resume = ok; });
    if (this.mode === "waiting") handOver(o);
    return super.publishRaw(channel, body, o, id);
  }
}

test("the limit is 5 s by default, one publication may ask for another one, and 0 turns it off", { timeout: 30_000 }, async () => {
  const a = new Silent("silent"), rt = runtime(a, "c");
  await rt.start();
  await Promise.all([refused(rt.publish("t.event", { n: 1 }), "PSO_DISPATCH_TIMEOUT", 5000, 6500), refused(rt.publish("t.event", { n: 2 }, { timeoutMs: 200 }), "PSO_DISPATCH_TIMEOUT", 200, 1500)]);
  const b = new Silent("silent"), off = runtime(b, "c", 0);
  await off.start();
  const p = off.publish("t.event", { n: 3 });
  assert.equal(await Promise.race([p.then(() => "answered"), new Promise((r) => setTimeout(() => r("waiting"), 5500))]), "waiting");
  b.resume();
  assert.equal((await p).channel, "c");
  await rt.stop(); await off.stop();
});

test("a message that was not handed over when the limit passed is refused as not sent, and is never sent afterwards", async () => {
  for (const [mode, code, written] of [["waiting", "PSO_DISPATCH_UNAVAILABLE", 0], ["sent", "PSO_DISPATCH_TIMEOUT", 1]] as const) {
    const a = new Silent(mode), rt = runtime(a, "c", 200);
    await rt.start();
    await refused(rt.publish("t.event", { n: 1 }), code, 200, 1500);
    a.resume();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(a.log.get("c")?.length ?? 0, written, mode);
    await rt.stop();
  }
});

test("dispatch.publishTimeout and PSO_DISPATCH_PUBLISH_TIMEOUT", () => {
  const dir = mkdtempSync(join(tmpdir(), "pso-pub-"));
  const load = (value?: string, env: Record<string, string> = {}): number | undefined => {
    writeFileSync(join(dir, "pso.config.json"), JSON.stringify({ dispatch: { enabled: true, provider: "redis", redis: { url: "redis://cache:6379" }, ...(value ? { publishTimeout: value } : {}) } }));
    return loadDispatchConfig({ projectDir: dir, source: "svc", env }).settings.publishTimeoutMs;
  };
  try {
    assert.deepEqual([load(), load("2s"), load("0s"), load("2s", { PSO_DISPATCH_PUBLISH_TIMEOUT: "750ms" })], [5000, 2000, 0, 750]);
    for (const bad of ["50ms", "11m"]) assert.throws(() => load(bad), /publishTimeout must be 0s \(no limit\) or between 100ms and 10m/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

let env: Record<string, string> | undefined, skip: string | false = false;
before(async () => {
  if (process.env["PSO_TEST_REDIS_URL"]) { env = process.env as Record<string, string>; return; }
  if (!dockerAvailable()) { skip = "no Docker engine: real broker tests not run"; return; }
  try { env = await up({ kinds: ["redis", "rabbitmq"] }); } catch (e) { skip = `brokers unavailable: ${(e as Error).message}`; }
});

test("Redis unreachable: refused in time and not delivered after it is back; Redis frozen: refused as unconfirmed", { timeout: 60_000 }, async (t) => {
  if (skip) return t.skip(skip);
  const link = await cuttable(env!["PSO_TEST_REDIS_URL"]!), channel = `pub-${rnd()}`, seen: number[] = [];
  const redis = (url: string): RedisStreamsAdapter => new RedisStreamsAdapter({ url, maxLength: 10000, minIdleMs: 60_000, blockMs: 300, streamCreation: "auto" });
  const producer = runtime(redis(link.url), channel, 800), consumer = runtime(redis(env!["PSO_TEST_REDIS_URL"]!), channel, 800, seen);
  await consumer.start(); await producer.start();
  try {
    await producer.publish("t.event", { n: 1 });
    await link.cut();
    await new Promise((r) => setTimeout(r, 100));
    await refused(producer.publish("t.event", { n: 2 }), "PSO_DISPATCH_UNAVAILABLE", 800, 2000);
    const waiting = producer.publish("t.event", { n: 3 }, { timeoutMs: 15_000 }); // an outage shorter than the limit costs nothing
    await link.restore();
    await waiting;
    await producer.publish("t.event", { n: 4 });
    await until(() => seen.includes(4));
    assert.deepEqual(seen, [1, 3, 4], "the refused event was not delivered later");
    link.freeze();
    await refused(producer.publish("t.event", { n: 5 }), "PSO_DISPATCH_TIMEOUT", 800, 2000);
  } finally { await link.restore(); await producer.stop(); await consumer.stop(); await link.close(); }
});

test("RabbitMQ unreachable: refused as not sent; RabbitMQ frozen: refused as unconfirmed", { timeout: 60_000 }, async (t) => {
  if (skip) return t.skip(skip);
  const link = await cuttable(env!["PSO_TEST_RABBITMQ_URL"]!), channel = `pub-${rnd()}`, seen: number[] = [];
  const rabbit = (url: string): RabbitMqAdapter => new RabbitMqAdapter({ url, exchangePrefix: "pso.test." });
  const rt = runtime(rabbit(link.url), channel, 800), consumer = runtime(rabbit(env!["PSO_TEST_RABBITMQ_URL"]!), channel, 800, seen);
  await consumer.start(); await rt.start();
  try {
    await rt.publish("t.event", { n: 1 });
    link.freeze();
    await refused(rt.publish("t.event", { n: 2 }), "PSO_DISPATCH_TIMEOUT", 800, 2000);
    await link.restore();
    await rt.publish("t.event", { n: 3 });
    await link.cut();
    await new Promise((r) => setTimeout(r, 200));
    await refused(rt.publish("t.event", { n: 4 }), "PSO_DISPATCH_UNAVAILABLE", 0, 2000);
    await link.restore();
    await until(() => (rt.adapter as unknown as { connected: boolean }).connected);
    await rt.publish("t.event", { n: 5 });
    await until(() => seen.includes(5));
    assert.ok(!seen.includes(4), "the refused event was not delivered later");
  } finally { await rt.stop(); await consumer.stop(); await link.close(); }
});
