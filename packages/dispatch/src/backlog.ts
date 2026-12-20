import type { DispatchAdapter } from "./adapter.ts";

/**
 * Consumer lag and dead-letter depth, read from the broker itself (never estimated from the runtime's own counters).
 *
 * A transport that can answer implements BacklogProbe. The sampler asks it in the background on its own timer: it never runs on the
 * message path, every broker question has a deadline, a tick is skipped while a question of an earlier tick is still unanswered (so
 * an unreachable broker never piles up requests), and a value that could not be read is `null` with the reason, never a zero.
 *
 *   lag      messages of the channel the consumer group has not received yet
 *            Redis: XINFO GROUPS `lag` (Redis 7+; null when Redis cannot tell, e.g. after trimming); RabbitMQ: the ready messages of the
 *            group's queue; Kafka: end offset minus committed offset, summed over the partitions (a partition with no commit counts from
 *            its first retained offset)
 *   pending  delivered to a consumer and not acknowledged yet: Redis only (XINFO GROUPS `pending`); null elsewhere
 *   depth    messages held in `<channel>.dlq`: Redis XLEN, RabbitMQ the ready messages of the dead-letter queue, Kafka end minus start
 *            offsets (records still retained). PSO never consumes dead letters itself, so this is what waits for a person.
 */
export interface BacklogProbe {
  consumerBacklog(channel: string, group: string): Promise<{ lag: number | null; pending: number | null }>;
  deadLetterDepth(deadLetterChannel: string): Promise<number>;
}

export const hasBacklogProbe = (a: DispatchAdapter): a is DispatchAdapter & BacklogProbe =>
  typeof (a as Partial<BacklogProbe>).consumerBacklog === "function" && typeof (a as Partial<BacklogProbe>).deadLetterDepth === "function";

export interface ConsumerBacklog { channel: string; group: string; lag: number | null; pending: number | null; error?: string }
export interface DeadLetterDepth { channel: string; deadLetterChannel: string; depth: number | null; error?: string }
export interface BacklogSnapshot { provider: string; sampledAt: string; durationMs: number; intervalMs: number; consumers: ConsumerBacklog[]; deadLetters: DeadLetterDepth[] }
export interface BacklogSettings { intervalMs: number; timeoutMs: number }
export const DEFAULT_BACKLOG: BacklogSettings = { intervalMs: 15_000, timeoutMs: 2_000 };

/** A short reason that is safe to show: the error code or type, never its message (which can carry an address). */
const reasonOf = (e: unknown): string => {
  if (e instanceof Error) { const code = (e as { code?: unknown }).code; return typeof code === "string" ? code : e.name; }
  return "error";
};

export class BacklogSampler {
  private readonly probe: BacklogProbe;
  private readonly provider: string;
  private readonly targets: Array<{ channel: string; group: string }>;
  private readonly deadLetters: string[];
  private readonly settings: BacklogSettings;
  private timer: NodeJS.Timeout | undefined;
  private last: BacklogSnapshot | undefined;
  /** broker questions sent and not answered yet (a timed-out question may still be queued in the client) */
  private outstanding = 0;
  private running: Promise<BacklogSnapshot | undefined> | undefined;
  private stopped = false;

  constructor(adapter: DispatchAdapter & BacklogProbe, targets: Array<{ channel: string; group: string }>, settings: BacklogSettings, deadLetter = true) {
    this.probe = adapter; this.provider = adapter.capabilities.provider; this.settings = settings;
    const seen = new Set<string>();
    this.targets = targets.filter((t) => { const k = `${t.channel}\u0000${t.group}`; if (seen.has(k)) return false; seen.add(k); return true; });
    this.deadLetters = deadLetter ? [...new Set(this.targets.map((t) => t.channel))] : [];
  }

  /** Samples now (in the background) and then every intervalMs. The timer never keeps the process alive. */
  start(): void {
    if (this.timer || this.stopped) return;
    // a service that only publishes consumes nothing here: there is nothing to ask the broker, and that is a complete answer
    if (this.targets.length === 0) { this.last = { provider: this.provider, sampledAt: new Date().toISOString(), durationMs: 0, intervalMs: this.settings.intervalMs, consumers: [], deadLetters: [] }; return; }
    void this.tick();
    this.timer = setInterval(() => { void this.tick(); }, this.settings.intervalMs);
    this.timer.unref();
  }

  stop(): void { this.stopped = true; if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  /** The last complete sample; undefined before the first one finished. */
  snapshot(): BacklogSnapshot | undefined { return this.last; }

  /** One sample now (also what the timer runs). Resolves undefined when skipped because the broker has not answered an earlier one. */
  async sampleNow(): Promise<BacklogSnapshot | undefined> { return this.tick(); }

  private tick(): Promise<BacklogSnapshot | undefined> {
    if (this.running) return this.running;
    if (this.outstanding > 0 || this.stopped) return Promise.resolve(undefined);
    this.running = this.sample().finally(() => { this.running = undefined; });
    return this.running;
  }

  private ask<T>(op: () => Promise<T>): Promise<T> {
    this.outstanding++;
    let p: Promise<T>;
    try { p = op(); } catch (e) { p = Promise.reject(e); }
    p.then(() => { this.outstanding--; }, () => { this.outstanding--; });
    let t: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_r, rej) => { t = setTimeout(() => rej(Object.assign(new Error("timeout"), { code: "timeout" })), this.settings.timeoutMs); t.unref(); });
    return Promise.race([p, deadline]).finally(() => clearTimeout(t));
  }

  private async sample(): Promise<BacklogSnapshot> {
    const t0 = Date.now();
    const [consumers, deadLetters] = await Promise.all([
      Promise.all(this.targets.map(async ({ channel, group }): Promise<ConsumerBacklog> => {
        try { const r = await this.ask(() => this.probe.consumerBacklog(channel, group)); return { channel, group, lag: r.lag, pending: r.pending }; }
        catch (e) { return { channel, group, lag: null, pending: null, error: reasonOf(e) }; }
      })),
      Promise.all(this.deadLetters.map(async (channel): Promise<DeadLetterDepth> => {
        const deadLetterChannel = `${channel}.dlq`;
        try { return { channel, deadLetterChannel, depth: await this.ask(() => this.probe.deadLetterDepth(deadLetterChannel)) }; }
        catch (e) { return { channel, deadLetterChannel, depth: null, error: reasonOf(e) }; }
      })),
    ]);
    const snap: BacklogSnapshot = { provider: this.provider, sampledAt: new Date().toISOString(), durationMs: Date.now() - t0, intervalMs: this.settings.intervalMs, consumers, deadLetters };
    if (!this.stopped) this.last = snap;
    return snap;
  }
}
