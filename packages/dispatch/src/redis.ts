import { randomBytes, randomUUID } from "node:crypto";
import type { Capabilities, ClaimResult, Delivery, DispatchAdapter, DispatchHealth, IdempotencyStore, PublishOptions, PublishResult, Subscription, SubscriptionHandle } from "./adapter.ts";
import type { DispatchConfig } from "./config.ts";
import { handOver } from "./adapter.ts";
import { DispatchError, serializeEnvelope, type DispatchEnvelope } from "./envelope.ts";
import { retryNames } from "./retry.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type RedisClient = any;

async function client(url: string): Promise<RedisClient> {
  const mod: any = await import("ioredis");
  const Redis = mod.Redis ?? mod.default;
  const r = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: null, enableReadyCheck: true, retryStrategy: (n: number) => Math.min(n * 200, 5000) });
  r.on("error", () => undefined); // surfaced through health() and failed operations; never logged with the URL
  try { await r.connect(); } catch (e) { r.disconnect(); throw e; } // a failed connect must not leave a client retrying forever
  return r;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const fieldsToObject = (f: string[]): Record<string, string> => { const o: Record<string, string> = {}; for (let i = 0; i + 1 < f.length; i += 2) o[f[i]!] = f[i + 1]!; return o; };

/**
 * Redis Streams (never Pub/Sub): XADD with approximate MAXLEN retention, consumer groups, XREADGROUP, XACK only after processing,
 * and recovery of stale pending entries (XAUTOCLAIM) so a crashed consumer's messages are processed by another one.
 */
export class RedisStreamsAdapter implements DispatchAdapter {
  readonly capabilities: Capabilities = { provider: "redis", publishAck: "XADD acknowledged by Redis: in memory, durable only if the server persists (AOF) or replicates", ordering: "per-key", consumerGroups: true, redelivery: true, delayedRetry: true, deadLetter: true, lag: true };
  private readonly cfg: DispatchConfig["redis"];
  private redis: RedisClient | undefined;
  private readonly extra: RedisClient[] = [];
  /** stop switches of every consumer loop: close() must end them even when the subscription handle is never stopped (a crashed consumer) */
  private readonly loops: Array<() => void> = [];
  private readonly consumer = `c-${process.pid}-${randomBytes(4).toString("hex")}`;

  constructor(cfg: DispatchConfig["redis"]) { this.cfg = cfg; }

  async connect(): Promise<void> {
    try { this.redis = await client(this.cfg.url); await this.redis.ping(); }
    catch (e) { throw new DispatchError("PSO_DISPATCH_CONNECT", `cannot connect to Redis (${(e as Error).name})`, { cause: e }); }
  }

  async publish(channel: string, envelope: DispatchEnvelope, o: PublishOptions = {}): Promise<PublishResult> {
    return this.publishRaw(channel, Buffer.from(serializeEnvelope(envelope)), { ...o, headers: { ...(o.headers ?? {}) } }, envelope.id);
  }

  async publishRaw(channel: string, body: Buffer, o: PublishOptions = {}, id?: string): Promise<PublishResult> {
    if (!this.redis) throw new DispatchError("PSO_DISPATCH_NOT_CONNECTED", "Redis adapter is not connected");
    const args: (string | Buffer)[] = [channel, "MAXLEN", "~", String(this.cfg.maxLength), "*", "envelope", body];
    if (o.key) args.push("key", o.key);
    for (const [k, v] of Object.entries(o.headers ?? {})) args.push(`h:${k}`, v);
    await this.ready(o); // nothing waits in the client's own queue, from which it would be sent long after the caller gave up
    handOver(o);
    const op = this.redis.xadd(...args) as Promise<string>;
    const guarded = o.timeoutMs ? Promise.race([op, sleep(o.timeoutMs).then(() => { throw new DispatchError("PSO_DISPATCH_TIMEOUT", `publish to ${channel} timed out`); })]) : op;
    const position = await guarded;
    return { id: id ?? position, channel, provider: "redis", position, acknowledgement: this.capabilities.publishAck };
  }

  /** Waits until the connection works again, or until the deadline of the publication. */
  private async ready(o: PublishOptions): Promise<void> {
    const r = this.redis;
    if (r.status === "ready") return;
    if (o.handover) o.handover.waiting = true;
    const signal = o.handover?.signal;
    await new Promise<void>((resolve, reject) => {
      const done = (fail?: string): void => { r.off("ready", ok); r.off("end", ended); signal?.removeEventListener("abort", late); if (fail) reject(new DispatchError("PSO_DISPATCH_UNAVAILABLE", fail)); else resolve(); };
      const ok = (): void => done(), ended = (): void => done("the connection to Redis is closed"), late = (): void => done("Redis is not reachable: the message was not sent");
      r.once("ready", ok); r.once("end", ended); signal?.addEventListener("abort", late, { once: true });
      if (r.status === "end") ended(); else if (signal?.aborted) late();
    });
  }

  async subscribe(s: Subscription): Promise<SubscriptionHandle> {
    if (!this.redis) throw new DispatchError("PSO_DISPATCH_NOT_CONNECTED", "Redis adapter is not connected");
    try {
      await this.redis.xgroup("CREATE", s.channel, s.group, "0", ...(this.cfg.streamCreation === "auto" ? ["MKSTREAM"] : []));
    } catch (e) {
      const m = String((e as Error).message);
      if (!m.includes("BUSYGROUP")) throw new DispatchError(m.includes("requires the key to exist") ? "PSO_DISPATCH_TOPOLOGY_MISSING" : "PSO_DISPATCH_SUBSCRIBE", m.includes("requires the key to exist") ? `stream "${s.channel}" does not exist and dispatch.redis.streamCreation is "require"` : `cannot create consumer group (${(e as Error).name})`, { cause: e });
    }
    // delayed redelivery: due retries of this group are moved from a sorted set into the group's own retry stream, read beside the channel
    const delayed = !!s.retryTiers?.length;
    const retryStream = retryNames.redisStream(s.channel, s.group), delayedKey = retryNames.redisDelayed(s.channel, s.group);
    if (delayed) {
      try { await this.redis.xgroup("CREATE", retryStream, s.group, "0", "MKSTREAM"); }
      catch (e) { if (!String((e as Error).message).includes("BUSYGROUP")) throw new DispatchError("PSO_DISPATCH_SUBSCRIBE", `cannot create the retry stream's consumer group (${(e as Error).name})`, { cause: e }); }
    }
    const streams = delayed ? [s.channel, retryStream] : [s.channel];
    const reader = await client(this.cfg.url); // a dedicated connection: XREADGROUP BLOCK would stall everything else
    this.extra.push(reader);
    let running = true, inFlight = 0, lastClaim = 0, reported = false;
    // stopping must never wait for Redis: while the reader is reconnecting, a blocked read stays queued inside the client and would
    // never settle (not even after disconnect()), so the loop races every read against this signal and leaves at once
    let halt: () => void = () => undefined;
    const halted = new Promise<undefined>((r) => { halt = () => r(undefined); });
    const read = <T>(op: Promise<T>): Promise<T | undefined> => { op.catch(() => undefined); return Promise.race([op, halted]); };
    this.loops.push(() => { running = false; halt(); clearInterval(mover); });
    const toDelivery = (id: string, f: string[], stream: string): Delivery => {
      const o = fieldsToObject(f);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(o)) if (k.startsWith("h:")) headers[k.slice(2)] = v;
      const d: Delivery = { channel: s.channel, body: Buffer.from(o["envelope"] ?? ""), headers, ack: async () => { await this.redis.xack(stream, s.group, id); inFlight--; }, nack: async () => { inFlight--; /* stays pending: reclaimed after dispatch.redis.minIdle */ } };
      if (delayed) d.retryLater = async (delayMs, h) => {
        // the same stream entry fields (body untouched) with the retry headers, behind a unique id: ZADD and XACK in one atomic step
        const fields: string[] = ["envelope", o["envelope"] ?? "", ...(o["key"] !== undefined ? ["key", o["key"]] : [])];
        for (const [k, v] of Object.entries(h)) fields.push(`h:${k}`, v);
        await this.redis.eval(SCHEDULE_RETRY, 2, delayedKey, stream, String(Date.now() + delayMs), JSON.stringify([randomUUID(), ...fields]), s.group, id);
        inFlight--;
      };
      return d;
    };
    const run = (id: string, f: string[], stream: string) => { inFlight++; const d = toDelivery(id, f, stream); void s.onMessage(d).catch(async () => { await d.nack(); }); };
    // the mover: due retries go to the retry stream (several consumers may run it: each entry is moved once, inside one script)
    const mover = delayed ? setInterval(() => { this.redis?.eval(MOVE_DUE, 2, delayedKey, retryStream, String(Date.now()), "100", String(this.cfg.maxLength)).catch(() => undefined); }, 250) : undefined;
    mover?.unref();
    // Redis lost the group (it restarted without its data, failed over to an empty replica, or the stream was deleted). Every read fails
    // from then on, so the groups are created again, from the start of the stream: what was published meanwhile is still delivered.
    const recreate = async (): Promise<boolean> => {
      try {
        let created = false;
        for (const stream of streams) {
          try { await read(reader.xgroup("CREATE", stream, s.group, "0", ...(stream !== s.channel || this.cfg.streamCreation === "auto" ? ["MKSTREAM"] : [])) as Promise<unknown>); created = true; }
          catch (e) { if (!String((e as Error).message).includes("BUSYGROUP")) throw e; } // another consumer of the group was faster
          if (!running) return false;
        }
        reported = false;
        if (created) s.log?.("warn", "the consumer group did not exist in Redis any more and was created again: Redis lost its data or the stream was deleted, and events that were not consumed before that are lost", { channel: s.channel, group: s.group });
        return true;
      } catch (e) {
        if (running && !reported) { reported = true; s.log?.("error", "the consumer group does not exist in Redis any more and cannot be created again yet; nothing is consumed until it is", { channel: s.channel, group: s.group, error: String((e as Error).message).includes("requires the key to exist") ? 'the stream does not exist and dispatch.redis.streamCreation is "require"' : (e as Error).name }); }
        return false;
      }
    };
    const loop = (async () => {
      while (running) {
        try {
          const free = s.concurrency - inFlight;
          if (free <= 0) { await sleep(10); continue; }
          const count = Math.min(free, s.batchSize);
          if (Date.now() - lastClaim > Math.max(500, this.cfg.minIdleMs / 2)) {
            lastClaim = Date.now();
            for (const stream of streams) {
              const claimed = await read(reader.xautoclaim(stream, s.group, this.consumer, this.cfg.minIdleMs, "0-0", "COUNT", count) as Promise<unknown[]>);
              if (!running) break;
              for (const [id, f] of (claimed?.[1] ?? []) as Array<[string, string[]]>) if (f) run(id, f, stream);
            }
            if (!running) break;
            if (s.concurrency - inFlight <= 0) continue;
          }
          const res = await read(reader.xreadgroup("GROUP", s.group, this.consumer, "COUNT", count, "BLOCK", this.cfg.blockMs, "STREAMS", ...streams, ...streams.map(() => ">")) as Promise<unknown>);
          if (!running) break;
          for (const [stream, entries] of (res ?? []) as Array<[string, Array<[string, string[]]>]>) for (const [id, f] of entries) run(id, f, String(stream));
        } catch (e) {
          if (!running) break;
          if (String((e as Error).message).startsWith("NOGROUP") && await recreate()) continue;
          if (!running) break;
          await sleep(500); // transient connection problems: ioredis reconnects; pending messages remain pending
        }
      }
    })();
    return {
      stop: async (timeoutMs) => {
        running = false; halt(); clearInterval(mover);
        const end = Date.now() + timeoutMs;
        while (inFlight > 0 && Date.now() < end) await sleep(10);
        reader.disconnect();
        await loop.catch(() => undefined);
      },
    };
  }

  /** Consumer lag and pending counts of a group (for diagnostics and Studio). */
  async groupInfo(channel: string, group: string): Promise<{ pending: number; lag: number | null } | undefined> {
    try {
      const groups = (await this.redis.xinfo("GROUPS", channel)) as Array<unknown[]>;
      for (const g of groups) { const o = fieldsToObject(g.map(String)); if (o["name"] === group) return { pending: Number(o["pending"]), lag: o["lag"] === undefined || o["lag"] === "" ? null : Number(o["lag"]) }; }
    } catch { /* no such stream */ }
    return undefined;
  }

  /** BacklogProbe (backlog.ts): like groupInfo, but a failure is an error to the sampler instead of "no information". */
  async consumerBacklog(channel: string, group: string): Promise<{ lag: number | null; pending: number | null }> {
    if (!this.redis) throw new DispatchError("PSO_DISPATCH_NOT_CONNECTED", "Redis adapter is not connected");
    const groups = (await this.redis.xinfo("GROUPS", channel)) as Array<unknown[]>;
    for (const g of groups) {
      const o = fieldsToObject(g.map((x) => (x === null ? "" : String(x))));
      if (o["name"] === group) return { lag: o["lag"] === undefined || o["lag"] === "" ? null : Number(o["lag"]), pending: Number(o["pending"]) };
    }
    throw new DispatchError("PSO_DISPATCH_GROUP_MISSING", "the consumer group does not exist on the stream");
  }

  /** BacklogProbe: entries held in the dead-letter stream (0 when nothing was ever dead-lettered: the stream does not exist yet). */
  async deadLetterDepth(deadLetterChannel: string): Promise<number> {
    if (!this.redis) throw new DispatchError("PSO_DISPATCH_NOT_CONNECTED", "Redis adapter is not connected");
    return Number(await this.redis.xlen(deadLetterChannel));
  }

  async health(): Promise<DispatchHealth> {
    try { await this.redis?.ping(); return this.redis ? { status: "up", detail: "PING answered" } : { status: "down", detail: "not connected" }; }
    catch (e) { return { status: "down", detail: `PING failed (${(e as Error).name})` }; }
  }

  async close(): Promise<void> {
    for (const stop of this.loops.splice(0)) stop();
    for (const r of this.extra) r.disconnect();
    const r = this.redis;
    this.redis = undefined;
    if (r) {
      // graceful first; if the server is gone quit() fails or hangs, and a client left in "reconnecting" would retry forever
      try { await Promise.race([r.quit(), sleep(1000)]); } catch { /* the connection is already broken */ }
      r.disconnect();
    }
  }
}

// Delayed redelivery. SCHEDULE_RETRY: KEYS delayed set, source stream; ARGV due (epoch ms), member, group, entry id. The copy is
// stored and the original acknowledged in one atomic step. MOVE_DUE: KEYS delayed set, retry stream; ARGV now, batch, maxLength. A member
// is a JSON array: a unique id followed by the stream entry's field/value pairs.
const SCHEDULE_RETRY = `redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2])
return redis.call('XACK', KEYS[2], ARGV[3], ARGV[4])`;
const MOVE_DUE = `local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
local n = 0
for _, m in ipairs(due) do
  if redis.call('ZREM', KEYS[1], m) == 1 then
    local f = cjson.decode(m)
    table.remove(f, 1)
    redis.call('XADD', KEYS[2], 'MAXLEN', '~', ARGV[3], '*', unpack(f))
    n = n + 1
  end
end
return n`;

// Each script is one atomic step on the server. A completion record is the value "1" (what earlier versions wrote, so their records
// stay valid); a lease is "p:<owner>" with its own expiry, so a consumer that crashed after claiming blocks nobody past the lease.
const CLAIM = `local v = redis.call('GET', KEYS[1])
if v == '1' then return 'done' end
if v and v ~= ARGV[1] then return 'busy' end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 'claimed'`;
const RENEW = `if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('PEXPIRE', KEYS[1], ARGV[2]) return 1 end return 0`;
const COMPLETE = `local v = redis.call('GET', KEYS[1])
if v and v ~= '1' and v ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], '1', 'PX', ARGV[2])
return 1`;
const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

/**
 * Durable, shared idempotency: duplicates are detected across restarts and instances, and the claim is atomic (one Lua step), so two
 * instances that receive the same event at the same moment cannot both run its handler while the first one holds its lease.
 * Connects on first use. A Redis failure is an error to the caller (the message is not handled and stays with the broker): the
 * store never answers "not seen" because it could not ask.
 */
export class RedisIdempotencyStore implements IdempotencyStore {
  private redis: RedisClient | undefined;
  private readonly source: string | RedisClient;
  private readonly prefix: string;
  constructor(source: string | RedisClient, prefix = "pso:idem:") { this.source = source; this.prefix = prefix; }
  private async conn(): Promise<RedisClient> {
    if (this.redis) return this.redis;
    if (typeof this.source !== "string") return (this.redis = this.source);
    try { this.redis = await client(this.source); } catch (e) { throw new DispatchError("PSO_DISPATCH_CONNECT", `cannot connect to Redis for idempotency (${(e as Error).name})`); }
    return this.redis;
  }
  async has(key: string): Promise<boolean> { return (await (await this.conn()).exists(this.prefix + key)) === 1; }
  async add(key: string, ttlMs: number): Promise<void> { await (await this.conn()).set(this.prefix + key, "1", "PX", ttlMs); }
  /** bound of one store command (ms): a store that cannot answer must fail, not hang the consumer (or shutdown) forever */
  timeoutMs = 5000;
  private async run<T>(script: string, key: string, a: string, b?: number): Promise<T> {
    const r = await this.conn();
    const op = (b === undefined ? r.eval(script, 1, this.prefix + key, a) : r.eval(script, 1, this.prefix + key, a, String(Math.max(1, Math.round(b))))) as Promise<T>;
    op.catch(() => undefined);
    let t: NodeJS.Timeout | undefined;
    try { return await Promise.race([op, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new DispatchError("PSO_DISPATCH_IDEMPOTENCY_UNAVAILABLE", "the idempotency store did not answer in time")), this.timeoutMs); })]); }
    finally { clearTimeout(t); }
  }
  async claim(key: string, owner: string, leaseMs: number): Promise<ClaimResult> { return this.run<ClaimResult>(CLAIM, key, "p:" + owner, leaseMs); }
  async renew(key: string, owner: string, leaseMs: number): Promise<boolean> { return (await this.run<number>(RENEW, key, "p:" + owner, leaseMs)) === 1; }
  async complete(key: string, owner: string, ttlMs: number): Promise<boolean> { return (await this.run<number>(COMPLETE, key, "p:" + owner, ttlMs)) === 1; }
  async release(key: string, owner: string): Promise<void> { await this.run<number>(RELEASE, key, "p:" + owner); }
  close(): void { this.redis?.disconnect(); }
}

export { client as connectRedis };
