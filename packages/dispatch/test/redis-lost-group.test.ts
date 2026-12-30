import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { DEFAULT_SETTINGS, DispatchRuntime, EventRegistry, MemoryIdempotencyStore, loadDispatchConfig } from "../src/index.ts";
import { RedisStreamsAdapter, connectRedis } from "../src/redis.ts";
import { retryNames } from "../src/retry.ts";
// @ts-expect-error plain ESM script shared with the Java tests
import { up, dockerAvailable } from "../../../support/scripts/dispatch-brokers.mjs";

/**
 * A Redis that comes back without its data (a restart without persistence, a failover to an empty replica) has no consumer groups any more,
 * and every read of a running consumer answers NOGROUP. Deleting the streams puts one consumer in exactly that situation without
 * disturbing the other tests that share the server.
 */
const skip = dockerAvailable() ? false : "Docker is not available";
const rnd = (): string => randomBytes(4).toString("hex");
const until = async (what: string, f: () => boolean, ms = 15_000): Promise<void> => { for (const end = Date.now() + ms; !f();) { if (Date.now() > end) throw new Error("not reached: " + what); await new Promise((r) => setTimeout(r, 25)); } };
let url = "", admin: { del(...k: string[]): Promise<number>; xgroup(...a: string[]): Promise<unknown>; disconnect(): void };
before(async () => { if (skip) return; url = (await up({ kinds: ["redis"], quiet: true }))["PSO_TEST_REDIS_URL"]; admin = await connectRedis(url); }, { timeout: 120_000 });
after(() => admin?.disconnect());

function runtime(channel: string, group: string, seen: number[], o: { delayed?: boolean; require?: boolean } = {}): { rt: DispatchRuntime; logs: string[] } {
  const cfg = loadDispatchConfig({ projectDir: tmpdir(), source: "svc", env: { PSO_DISPATCH_PROVIDER: "redis", PSO_DISPATCH_REDIS_URL: url } }).redis;
  const registry = new EventRegistry(); registry.add({ name: "t.event", version: 1, channel });
  const logs: string[] = [];
  const settings = { source: "svc", ...DEFAULT_SETTINGS, ...(o.delayed ? { retry: { ...DEFAULT_SETTINGS.retry, mode: "delayed" as const, delays: [200] } } : {}) };
  const rt = new DispatchRuntime({ settings, adapter: new RedisStreamsAdapter({ ...cfg, blockMs: 300, ...(o.require ? { streamCreation: "require" as const } : {}) }), registry, idempotency: new MemoryIdempotencyStore(), log: (level, msg) => { if (msg.includes("consumer group")) logs.push(level); } });
  rt.registerFunction("t.event", (p, c) => { const n = (p as { n: number }).n; if (n < 0 && c.attempt === 1) throw new Error("first attempt"); seen.push(n); }, { group });
  return { rt, logs };
}

test("consumers go on after Redis lost their group, more than once, and say so in the log", { skip, timeout: 60_000 }, async () => {
  const ch = `lost-${rnd()}`, seen: number[] = [], a = runtime(ch, "g", seen), b = runtime(ch, "g", seen), other: number[] = [], c = runtime(ch, "h", other);
  await Promise.all([a.rt.start(), b.rt.start(), c.rt.start()]);
  for (const n of [1, 2, 3]) {
    if (n > 1) await admin.del(ch);
    await a.rt.publish("t.event", { n });
    await until(`event ${n} in both groups`, () => seen.includes(n) && other.includes(n));
  }
  assert.deepEqual([seen, other], [[1, 2, 3], [1, 2, 3]], "once in each group");
  assert.ok(a.logs.length + b.logs.length >= 1 && c.logs.length >= 1 && [...a.logs, ...b.logs, ...c.logs].every((l) => l === "warn"), JSON.stringify([a.logs, b.logs, c.logs]));
  await Promise.all([a.rt.stop(), b.rt.stop(), c.rt.stop()]);
});

test("delayed retries go on as well: the group of the retry stream is created again too", { skip, timeout: 60_000 }, async () => {
  const ch = `lost-${rnd()}`, seen: number[] = [], { rt } = runtime(ch, "g", seen, { delayed: true });
  await rt.start();
  await rt.publish("t.event", { n: -1 });
  await until("the first retry", () => seen.includes(-1));
  await admin.del(ch, retryNames.redisStream(ch, "g"));
  await rt.publish("t.event", { n: -2 });
  await until("a retry after the loss", () => seen.includes(-2));
  await rt.stop();
});

test('streamCreation "require": the stream is not created behind the operator\'s back; consuming goes on when it exists again', { skip, timeout: 60_000 }, async () => {
  const ch = `lost-${rnd()}`, seen: number[] = [];
  await admin.xgroup("CREATE", ch, "setup", "0", "MKSTREAM");
  const { rt, logs } = runtime(ch, "g", seen, { require: true });
  await rt.start();
  await admin.del(ch);
  await until("the error in the log", () => logs.length === 1);
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(logs, ["error"], "reported once, not at every attempt");
  await rt.publish("t.event", { n: 1 }); // creates the stream
  await until("the event", () => seen.includes(1));
  assert.deepEqual(logs, ["error", "warn"]);
  await rt.stop();
});
