// PSO Dispatch interoperability agent (TypeScript reference, @pso/dispatch): the line protocol of support/scripts/interop/agents/python_agent.py.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DispatchRuntime, DEFAULT_SETTINGS, EventRegistry, loadTrustKeys, type TrustMode } from "../../../../packages/dispatch/src/index.ts";
import { RedisStreamsAdapter } from "../../../../packages/dispatch/src/redis.ts";
import { RabbitMqAdapter } from "../../../../packages/dispatch/src/rabbitmq.ts";
import { KafkaAdapter } from "../../../../packages/dispatch/src/kafka.ts";

const e = process.env as Record<string, string>;
const provider = e["CL_PROVIDER"]!;
const adapter = provider === "redis" ? new RedisStreamsAdapter({ url: e["PSO_TEST_REDIS_URL"]!, maxLength: 100000, minIdleMs: 60_000, blockMs: 300, streamCreation: "auto" })
  : provider === "rabbitmq" ? new RabbitMqAdapter({ url: e["PSO_TEST_RABBITMQ_URL"]!, exchangePrefix: "pso." })
    : new KafkaAdapter({ brokers: [e["PSO_TEST_KAFKA_BROKERS"]!], clientId: `ts-agent-${process.pid}`, topicCreation: "auto", partitions: 1, replicationFactor: 1, ssl: false });

const registry = new EventRegistry();
const doc = JSON.parse(readFileSync(join(e["CL_EVENTS_DIR"] ?? join(import.meta.dirname, "..", "dispatch"), "interop.events.json"), "utf8")) as { events: Array<Record<string, unknown>> };
for (const d of doc.events) registry.add(d as never);
const source = e["CL_SOURCE"]!;
const problems: Array<{ code: string; message: string }> = [];
const keys = loadTrustKeys(e, source, problems);
if (problems.length) { process.stdout.write(`ERROR PSO_DISPATCH_TRUST_KEY ${problems.map((p) => p.message).join("; ")}\n`); process.exit(2); }
const runtime = new DispatchRuntime({ settings: { source, ...DEFAULT_SETTINGS, retry: { ...DEFAULT_SETTINGS.retry, initialDelayMs: 20 }, trust: { mode: (e["CL_TRUST_MODE"] || "off") as TrustMode, ...keys } }, adapter, registry });

const canon = (v: unknown): unknown => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v;

if (e["CL_MODE"] === "consume") {
  for (const type of ["it.user-created", "it.order-placed"]) {
    runtime.registerFunction(type, (payload, ctx) => {
      const env = ctx.envelope;
      process.stdout.write(`RECEIVED ${JSON.stringify({ type: env.type, id: env.id, source: env.source, correlationId: env.correlationId, version: env.version, verifiedSource: ctx.verifiedSource ?? null, payload, canonical: JSON.stringify(canon(payload)) })}\n`);
    }, { group: e["CL_GROUP"]! });
  }
  await runtime.start();
  process.stdout.write("READY\n");
  process.stdin.resume();
  process.stdin.on("close", async () => { await runtime.stop(); process.exit(0); });
} else {
  await runtime.start();
  try {
    const r = await runtime.publish(e["CL_TYPE"]!, JSON.parse(e["CL_PAYLOAD"]!), { correlationId: e["CL_CORRELATION"]!, id: e["CL_ID"]! });
    process.stdout.write(`PUBLISHED ${r.provider}\n`);
  } catch (err) { process.stdout.write(`ERROR ${(err as { code?: string }).code ?? "error"} ${(err as Error).message}\n`); }
  await runtime.stop();
  process.exit(0);
}
