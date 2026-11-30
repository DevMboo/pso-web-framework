// PSO Dispatch testing for unit tests: the REAL Dispatch runtime (contract validation, schemas, envelope, retries, dead letter,
// idempotency) on the in-process test adapter. Published events are captured and asserted on; handlers can be exercised with delivered
// events. It is not a broker: Redis, RabbitMQ and Kafka behaviour belongs to integration tests (pso test --type integration).
import { DEFAULT_SETTINGS, DispatchRuntime, EventRegistry, MemoryIdempotencyStore, parseEnvelope, type DispatchEnvelope, type EventDecl, type EventsDefinition } from "@pso/dispatch";
import { MemoryAdapter } from "@pso/dispatch/testing";
import { PsoAssertionError } from "./assert.ts";
import { diffValues } from "./diff.ts";

export interface CapturedEvent { channel: string; envelope: DispatchEnvelope; headers: Record<string, string> }

export class TestDispatch {
  readonly adapter = new MemoryAdapter();
  readonly runtime: DispatchRuntime;
  constructor(o: { source: string; events: EventsDefinition | readonly EventDecl[]; retry?: Partial<(typeof DEFAULT_SETTINGS)["retry"]> }) {
    const registry = new EventRegistry();
    for (const e of Array.isArray(o.events) ? o.events : (o.events as EventsDefinition).events) registry.add(e as EventDecl);
    this.runtime = new DispatchRuntime({
      settings: { ...DEFAULT_SETTINGS, source: o.source, retry: { ...DEFAULT_SETTINGS.retry, initialDelayMs: 1, maxDelayMs: 5, ...(o.retry ?? {}) } } as never,
      adapter: this.adapter, registry, idempotency: new MemoryIdempotencyStore(), sleep: async () => undefined, log: () => undefined,
    });
  }
  async start(): Promise<this> { await this.adapter.connect(); await this.runtime.start(); return this; }
  async stop(): Promise<void> { await this.runtime.stop(); }

  /** Every event published so far, parsed with the real envelope parser (an invalid envelope fails here). */
  get published(): CapturedEvent[] {
    const out: CapturedEvent[] = [];
    for (const [channel, list] of this.adapter.log) { if (channel.endsWith(".dlq")) continue; for (const m of list) out.push({ channel, envelope: parseEnvelope(m.body), headers: m.headers }); }
    return out;
  }
  /** Messages that ended in a dead-letter channel, with the reason the runtime recorded. */
  get deadLettered(): Array<{ channel: string; reason?: string; envelope?: DispatchEnvelope }> {
    const out: Array<{ channel: string; reason?: string; envelope?: DispatchEnvelope }> = [];
    for (const [channel, list] of this.adapter.log) if (channel.endsWith(".dlq")) for (const m of list) { let env: DispatchEnvelope | undefined; try { env = parseEnvelope(m.body); } catch { env = undefined; } out.push({ channel, ...(m.headers["x-pso-reason"] ? { reason: m.headers["x-pso-reason"] } : {}), ...(env ? { envelope: env } : {}) }); }
    return out;
  }

  /** Exactly `times` (default 1) events of `type` were published, and the payload of the last one contains `payload`. Returns them. */
  assertPublished(type: string, payload?: Record<string, unknown>, times = 1): CapturedEvent[] {
    const all = this.published, hits = all.filter((e) => e.envelope.type === type);
    if (hits.length !== times) throw new PsoAssertionError({ message: `expected ${times} "${type}" event(s), ${hits.length} published`, expected: times, actual: hits.length, operator: "published", differences: [{ path: `events[type=${type}].length`, kind: "changed", expected: String(times), actual: String(hits.length) }], stackStart: this.assertPublished });
    if (payload) {
      const got = hits[hits.length - 1]!.envelope.payload as Record<string, unknown>;
      const sub = Object.fromEntries(Object.keys(payload).map((k) => [k, got?.[k]]));
      const d = diffValues(payload, sub).map((x) => ({ ...x, path: x.path.replace(/^\$/, "$.payload") }));
      if (d.length) throw new PsoAssertionError({ message: `the payload of "${type}" is not the expected one`, expected: payload, actual: got, differences: d, operator: "published", stackStart: this.assertPublished });
    }
    return hits;
  }
  /** No event of `type` (or no event at all) was published. */
  assertNothingPublished(type?: string): void {
    const hits = this.published.filter((e) => !type || e.envelope.type === type);
    if (hits.length) throw new PsoAssertionError({ message: `expected no ${type ? `"${type}" ` : ""}event, ${hits.length} published`, expected: 0, actual: hits.map((h) => h.envelope.type), operator: "published" });
  }
}

export const createTestDispatch = (o: ConstructorParameters<typeof TestDispatch>[0]): TestDispatch => new TestDispatch(o);

/** An envelope (object, JSON text or bytes) is a valid PSO envelope (the parser of every runtime), with the given metadata. */
export function assertEnvelope(raw: string | Buffer | DispatchEnvelope, expected: Partial<Pick<DispatchEnvelope, "type" | "version" | "source" | "correlationId">> = {}): DispatchEnvelope {
  let env: DispatchEnvelope;
  try { env = typeof raw === "object" && !Buffer.isBuffer(raw) ? parseEnvelope(JSON.stringify(raw)) : parseEnvelope(raw as string | Buffer); }
  catch (e) { throw new PsoAssertionError({ message: `not a valid PSO Dispatch envelope: ${(e as Error).message}`, expected: "a valid envelope (envelopeVersion 1)", actual: String(raw).slice(0, 300), operator: "envelope", code: "PSO_TEST_CONTRACT_MISMATCH", stackStart: assertEnvelope }); }
  const d = diffValues(expected, Object.fromEntries(Object.keys(expected).map((k) => [k, (env as unknown as Record<string, unknown>)[k]])));
  if (d.length) throw new PsoAssertionError({ message: "the envelope metadata is not the expected one", expected, actual: env, differences: d, operator: "envelope", stackStart: assertEnvelope });
  return env;
}
