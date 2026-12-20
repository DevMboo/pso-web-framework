/**
 * Broker-side delayed redelivery (`dispatch.retry.mode: "delayed"`): the policy arithmetic, the headers a scheduled retry carries and the
 * names of the retry topology. Every runtime implements the same rules.
 * Shared cross-language fixtures live in support/fixtures/contracts/dispatch/delayed-retry.json (the cases they all must agree on).
 */
export type RetryMode = "inline" | "delayed";
export const RETRY_MODES: readonly RetryMode[] = ["inline", "delayed"];

export interface RetryPolicy {
  enabled: boolean; maxAttempts: number; initialDelayMs: number; maxDelayMs: number; multiplier: number;
  /** "inline" (default): in-process backoff while the message stays unacknowledged. "delayed": the broker holds the message until it is due */
  mode?: RetryMode;
  /** explicit delays (ms) after attempt 1, 2, ...; the last one repeats. Absent: the backoff numbers above */
  delaysMs?: number[];
}

export const MIN_RETRY_DELAY_MS = 100;
export const MAX_RETRY_DELAY_MS = 7 * 24 * 3_600_000;
export const MAX_RETRY_TIERS = 10;

export const ATTEMPT_HEADER = "x-pso-attempt";
export const DUE_HEADER = "x-pso-retry-due";

/** The delay (ms) after the failure of attempt n (n >= 1). */
export function delayFor(r: RetryPolicy, n: number): number {
  if (r.delaysMs && r.delaysMs.length) return r.delaysMs[Math.min(n - 1, r.delaysMs.length - 1)]!;
  return Math.min(r.maxDelayMs, Math.round(r.initialDelayMs * Math.pow(r.multiplier, n - 1)));
}

export const maxAttemptsOf = (r: RetryPolicy): number => (r.enabled ? Math.max(1, r.maxAttempts) : 1);

/** The distinct delays a policy can schedule, ascending: one retry queue (RabbitMQ) or topic (Kafka) each. */
export function retryTiers(r: RetryPolicy): number[] {
  const s = new Set<number>();
  for (let n = 1; n < maxAttemptsOf(r); n++) s.add(delayFor(r, n));
  return [...s].sort((a, b) => a - b);
}

/** Problems of a retry policy (empty when valid). */
export function retryProblems(r: RetryPolicy): string[] {
  const p: string[] = [];
  const mode = r.mode ?? "inline";
  if (!RETRY_MODES.includes(mode)) p.push(`retry.mode must be one of ${RETRY_MODES.join(", ")}`);
  for (const d of r.delaysMs ?? []) if (!Number.isInteger(d) || d < MIN_RETRY_DELAY_MS || d > MAX_RETRY_DELAY_MS) p.push(`retry.delays: every delay must be between 100ms and 168h (7 days), got ${d}ms`);
  if (mode === "delayed" && !p.length && retryTiers(r).length > MAX_RETRY_TIERS) p.push(`retry.delays: at most ${MAX_RETRY_TIERS} distinct delays (each is a retry queue or topic on the broker)`);
  return p;
}

/** The attempt a delivery runs: the scheduled attempt of a retry meant for this group, otherwise 1; never above maxAttempts. */
export function attemptOf(headers: Record<string, string | undefined>, group: string, maxAttempts: number): number {
  const raw = headers[ATTEMPT_HEADER];
  if (raw === undefined || headers["x-pso-group"] !== group || !/^\d+$/.test(raw)) return 1;
  const n = Number(raw);
  return n >= 2 ? Math.min(n, Math.max(1, maxAttempts)) : 1;
}

/** RabbitMQ's dead-letter bookkeeping never travels with a scheduled copy (the broker writes it again). */
const BROKER_OWNED = /^(x-death|x-first-death-.*|x-last-death-.*)$/;

/** The headers of a scheduled retry: the original ones (signature included) plus the attempt it will run and when it is due. */
export function retryHeaders(original: Record<string, string>, channel: string, group: string, nextAttempt: number, nowMs: number, delayMs: number): Record<string, string> {
  const h: Record<string, string> = {};
  for (const [k, v] of Object.entries(original)) if (!BROKER_OWNED.test(k) && k !== ATTEMPT_HEADER && k !== DUE_HEADER && k !== "x-pso-group" && k !== "x-pso-original-channel") h[k] = v;
  h[ATTEMPT_HEADER] = String(nextAttempt);
  h[DUE_HEADER] = String(nowMs + delayMs);
  h["x-pso-group"] = group;
  h["x-pso-original-channel"] = channel;
  return h;
}

/** Retry topology names, identical in every runtime (a consumer group may move from one runtime to another). */
export const retryNames = {
  redisDelayed: (channel: string, group: string): string => `${channel}:retry:${group}:delayed`,
  redisStream: (channel: string, group: string): string => `${channel}:retry:${group}`,
  /** `queue` is the group's main queue (<prefix><channel>.<group>) */
  rabbitQueue: (queue: string, delayMs: number): string => `${queue}.retry.${delayMs}`,
  kafkaTopic: (channel: string, group: string, delayMs: number): string => `${channel}.${group}.retry-${delayMs}ms`,
  kafkaGroup: (group: string): string => `${group}.retry`,
};

/** A consumer's own retry policy (`@DispatchConsumer(..., { retry })`): it overrides the service's dispatch.retry for its group. */
export interface ConsumerRetry { mode?: RetryMode; /** durations ("5s", "500ms") or milliseconds */ delays?: Array<string | number>; maxAttempts?: number }

const DURATION = /^(\d+)(ms|s|m|h)$/;
/** "<int>(ms|s|m|h)" or a number of milliseconds; undefined when it is neither */
export function durationMs(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  const m = DURATION.exec(String(v).trim());
  return m ? Number(m[1]) * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as const)[m[2] as "ms" | "s" | "m" | "h"] : undefined;
}

/** The effective policy of a consumer group: the service's policy with the consumer's override applied. */
export function effectivePolicy(base: RetryPolicy, o: ConsumerRetry | undefined): RetryPolicy {
  if (!o) return base;
  const r: RetryPolicy = { ...base };
  if (o.mode !== undefined) r.mode = o.mode;
  if (o.maxAttempts !== undefined) r.maxAttempts = o.maxAttempts;
  if (o.delays !== undefined) r.delaysMs = o.delays.map((d) => durationMs(d) ?? Number.NaN);
  return r;
}
