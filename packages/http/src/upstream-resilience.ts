import { readFileSync } from "node:fs";
import { join } from "node:path";
import { log } from "./logger.ts";

/**
 * Resilience of the orchestrator's calls to its upstream services (`Upstream.forward*` and `UpstreamClient`): bounded retries and a
 * per-upstream circuit breaker. The same semantics are implemented by Spring's PsoHttpClient and by the .NET, Laravel and Python service
 * clients, so every PSO runtime behaves alike:
 *
 * Retries (default: 2 attempts in total)
 *  - only GET, HEAD, OPTIONS, PUT and DELETE; POST and PATCH only with `retryNonIdempotent` AND an `Idempotency-Key` header;
 *  - only after a connection failure (refused, unreachable, reset before an answer), a timeout before an answer, or a 502/503/504 answer;
 *    never after a TLS failure, another status, an oversized response or a cancellation;
 *  - never when the request body is a stream that cannot be sent again, never once the answer started streaming to the client;
 *  - exponential backoff with full jitter: before attempt n+1 the wait is random(0, min(maxBackoffMs, backoffMs * 2^(n-1)));
 *    a `Retry-After` of the retried answer replaces that wait;
 *  - one deadline for the whole call (the call's timeout): a retry whose wait would end after it is not started.
 *
 * Circuit breaker (opt-in, `circuitBreaker.enabled`)
 *  - every attempt is recorded: a connection failure, a timeout, a TLS failure or a 5xx answer is a failure; any other answer a success;
 *  - `failureThreshold` consecutive failures open the circuit: calls then fail at once, without network I/O, with the `upstream_unavailable`
 *    problem (503) and a `Retry-After` header;
 *  - after `openMs` the next call is a probe (half-open; at most `halfOpenProbes` at once); `halfOpenProbes` successes close the circuit,
 *    a failure opens it again for another `openMs`.
 *  State is per orchestrator process.
 *
 * Settings: pso.config.json `http.upstreams.<name>.retry.{maxAttempts,backoffMs,maxBackoffMs,retryNonIdempotent}` and
 * `http.upstreams.<name>.circuitBreaker.{enabled,failureThreshold,openMs,halfOpenProbes}`, or the variables PSO_UPSTREAM_<NAME>_RETRY_MAX_ATTEMPTS,
 * _RETRY_BACKOFF_MS, _RETRY_MAX_BACKOFF_MS, _RETRY_NON_IDEMPOTENT, _CIRCUIT_BREAKER, _CIRCUIT_FAILURE_THRESHOLD, _CIRCUIT_OPEN_MS,
 * _CIRCUIT_HALF_OPEN_PROBES (the variable wins). An invalid value stops start-up.
 */

export interface RetrySettings { maxAttempts: number; backoffMs: number; maxBackoffMs: number; retryNonIdempotent: boolean }
export interface BreakerSettings { enabled: boolean; failureThreshold: number; openMs: number; halfOpenProbes: number }
export interface ResilienceSettings { retry: RetrySettings; breaker: BreakerSettings }

export const DEFAULT_RETRY: RetrySettings = Object.freeze({ maxAttempts: 2, backoffMs: 100, maxBackoffMs: 2000, retryNonIdempotent: false });
export const DEFAULT_BREAKER: BreakerSettings = Object.freeze({ enabled: false, failureThreshold: 5, openMs: 30_000, halfOpenProbes: 1 });
export const DEFAULT_RESILIENCE: ResilienceSettings = Object.freeze({ retry: DEFAULT_RETRY, breaker: DEFAULT_BREAKER });

/** suffixes of PSO_UPSTREAM_<NAME>_* variables that configure an upstream (they never name one) */
export const RESILIENCE_SUFFIXES = ["RETRY_MAX_ATTEMPTS", "RETRY_BACKOFF_MS", "RETRY_MAX_BACKOFF_MS", "RETRY_NON_IDEMPOTENT", "CIRCUIT_BREAKER", "CIRCUIT_FAILURE_THRESHOLD", "CIRCUIT_OPEN_MS", "CIRCUIT_HALF_OPEN_PROBES"] as const;

const envName = (service: string): string => service.toUpperCase().replace(/[^A-Z0-9]/g, "_");

/** Retry and circuit-breaker settings of one upstream; problems are appended (each names the variable or key). */
export function loadUpstreamResilience(service: string, env: NodeJS.ProcessEnv, projectDir: string | undefined, problems: string[]): ResilienceSettings {
  let file: Record<string, unknown> = {};
  if (projectDir) {
    try {
      const doc = JSON.parse(readFileSync(join(projectDir, "pso.config.json"), "utf8").replace(/^\uFEFF/, "")) as { http?: { upstreams?: Record<string, Record<string, unknown>> } };
      file = doc.http?.upstreams?.[service] ?? {};
    } catch { /* no or unreadable file: the variables still apply */ }
  }
  const section = (k: string): Record<string, unknown> => { const v = file[k]; return typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {}; };
  const fileRetry = section("retry"), fileBreaker = section("circuitBreaker");
  const prefix = `PSO_UPSTREAM_${envName(service)}_`;
  const read = (suffix: string, from: Record<string, unknown>, key: string): { raw: unknown; name: string } | undefined => {
    const v = env[prefix + suffix];
    if (v !== undefined && v !== "") return { raw: v, name: prefix + suffix };
    if (from[key] !== undefined) return { raw: from[key], name: `http.upstreams.${service}.${from === fileRetry ? "retry" : "circuitBreaker"}.${key}` };
    return undefined;
  };
  const int = (suffix: string, from: Record<string, unknown>, key: string, def: number, min: number, max: number): number => {
    const r = read(suffix, from, key);
    if (!r) return def;
    const n = typeof r.raw === "number" ? r.raw : typeof r.raw === "string" && /^\d+$/.test(r.raw.trim()) ? Number(r.raw.trim()) : NaN;
    if (!Number.isInteger(n) || n < min || n > max) { problems.push(`${service}: ${r.name} must be a whole number between ${min} and ${max} (got ${JSON.stringify(String(r.raw).slice(0, 20))})`); return def; }
    return n;
  };
  const bool = (suffix: string, from: Record<string, unknown>, key: string, def: boolean): boolean => {
    const r = read(suffix, from, key);
    if (!r) return def;
    if (r.raw === true || r.raw === false) return r.raw;
    const s = String(r.raw).trim().toLowerCase();
    if (s === "true" || s === "false") return s === "true";
    problems.push(`${service}: ${r.name} must be true or false (got ${JSON.stringify(String(r.raw).slice(0, 20))})`);
    return def;
  };
  const backoffMs = int("RETRY_BACKOFF_MS", fileRetry, "backoffMs", DEFAULT_RETRY.backoffMs, 1, 60_000);
  const maxBackoffSet = read("RETRY_MAX_BACKOFF_MS", fileRetry, "maxBackoffMs") !== undefined;
  const maxBackoffMs = int("RETRY_MAX_BACKOFF_MS", fileRetry, "maxBackoffMs", Math.max(DEFAULT_RETRY.maxBackoffMs, backoffMs), 1, 60_000);
  if (maxBackoffSet && maxBackoffMs < backoffMs) problems.push(`${service}: the retry maxBackoffMs (${maxBackoffMs}) must not be lower than backoffMs (${backoffMs})`);
  return {
    retry: {
      maxAttempts: int("RETRY_MAX_ATTEMPTS", fileRetry, "maxAttempts", DEFAULT_RETRY.maxAttempts, 1, 5),
      backoffMs, maxBackoffMs,
      retryNonIdempotent: bool("RETRY_NON_IDEMPOTENT", fileRetry, "retryNonIdempotent", DEFAULT_RETRY.retryNonIdempotent),
    },
    breaker: {
      enabled: bool("CIRCUIT_BREAKER", fileBreaker, "enabled", DEFAULT_BREAKER.enabled),
      failureThreshold: int("CIRCUIT_FAILURE_THRESHOLD", fileBreaker, "failureThreshold", DEFAULT_BREAKER.failureThreshold, 1, 1000),
      openMs: int("CIRCUIT_OPEN_MS", fileBreaker, "openMs", DEFAULT_BREAKER.openMs, 100, 3_600_000),
      halfOpenProbes: int("CIRCUIT_HALF_OPEN_PROBES", fileBreaker, "halfOpenProbes", DEFAULT_BREAKER.halfOpenProbes, 1, 100),
    },
  };
}

const IDEMPOTENT = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]);

/** Whether a request with this method and these headers may be sent more than once. */
export function retryEligible(method: string, headers: Readonly<Record<string, string | string[] | undefined>>, retry: RetrySettings): boolean {
  if (retry.maxAttempts <= 1) return false;
  const m = method.toUpperCase();
  if (IDEMPOTENT.has(m)) return true;
  if (m !== "POST" && m !== "PATCH") return false;
  return retry.retryNonIdempotent && Object.keys(headers).some((k) => k.toLowerCase() === "idempotency-key" && headers[k] !== undefined && headers[k] !== "");
}

/** Answers that are retried (the upstream or a gateway in front of it says "try again"). */
export const transientStatus = (status: number): boolean => status === 502 || status === 503 || status === 504;

/** Full-jitter exponential backoff before attempt `made + 1`. */
export function backoffDelay(made: number, retry: RetrySettings, random: () => number = Math.random): number {
  const cap = Math.min(retry.maxBackoffMs, retry.backoffMs * 2 ** Math.max(0, made - 1));
  return Math.floor(random() * cap);
}

/** `Retry-After` (delta-seconds or an HTTP-date) in milliseconds; undefined when absent or unreadable. */
export function parseRetryAfter(value: string | string[] | undefined, now: number = Date.now()): number | undefined {
  const v = Array.isArray(value) ? value[0] : value;
  if (v === undefined) return undefined;
  const s = v.trim();
  if (/^\d+$/.test(s)) return Number(s) * 1000;
  if (!/[a-z]/i.test(s)) return undefined;
  const at = Date.parse(s);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

export type BreakerState = "closed" | "open" | "half_open";
/** Permission to make one attempt; give it back with `record()` (or `release()` when nothing was sent / the caller cancelled). */
export interface BreakerPermit { readonly probe: boolean; readonly epoch: number }
export interface BreakerSnapshot { state: BreakerState; consecutiveFailures: number; opens: number; retryAfterSeconds?: number }

/** One upstream's circuit breaker. Transitions happen when calls arrive (no timers). */
export class CircuitBreaker {
  private state: BreakerState = "closed";
  private failures = 0;
  private openedAt = 0;
  private probesInFlight = 0;
  private probeSuccesses = 0;
  private epoch = 0;
  private opened = 0;
  readonly service: string;
  readonly settings: BreakerSettings;
  private readonly now: () => number;
  constructor(service: string, settings: BreakerSettings, now: () => number = Date.now) { this.service = service; this.settings = settings; this.now = now; }

  /** A permit for one attempt, or how long to wait (ms) when the circuit refuses it. */
  acquire(): BreakerPermit | { refusedForMs: number } {
    const t = this.now();
    if (this.state === "open") {
      const left = this.openedAt + this.settings.openMs - t;
      if (left > 0) return { refusedForMs: left };
      this.transition("half_open");
    }
    if (this.state === "half_open") {
      if (this.probesInFlight >= this.settings.halfOpenProbes) return { refusedForMs: 1000 };
      this.probesInFlight++;
      return { probe: true, epoch: this.epoch };
    }
    return { probe: false, epoch: this.epoch };
  }

  /** The outcome of an attempt made with `permit`: `failure` = no answer (connection, timeout, TLS) or a 5xx answer. */
  record(permit: BreakerPermit, failure: boolean): void {
    if (permit.probe && permit.epoch === this.epoch) this.probesInFlight = Math.max(0, this.probesInFlight - 1);
    if (permit.epoch !== this.epoch) return; // an attempt that started in an earlier state says nothing about this one
    if (this.state === "half_open") {
      if (failure) { this.failures++; this.open(); return; }
      if (++this.probeSuccesses >= this.settings.halfOpenProbes) { this.failures = 0; this.transition("closed"); }
      return;
    }
    if (!failure) { this.failures = 0; return; }
    if (++this.failures >= this.settings.failureThreshold) this.open();
  }

  /** Gives a permit back without an outcome (nothing was sent, or the caller cancelled). */
  release(permit: BreakerPermit): void { if (permit.probe && permit.epoch === this.epoch) this.probesInFlight = Math.max(0, this.probesInFlight - 1); }

  snapshot(): BreakerSnapshot {
    const left = this.state === "open" ? this.openedAt + this.settings.openMs - this.now() : 0;
    return { state: left <= 0 && this.state === "open" ? "half_open" : this.state, consecutiveFailures: this.failures, opens: this.opened, ...(left > 0 ? { retryAfterSeconds: Math.max(1, Math.ceil(left / 1000)) } : {}) };
  }

  private open(): void { this.openedAt = this.now(); this.opened++; this.transition("open"); }
  private transition(to: BreakerState): void {
    if (to === this.state && to !== "open") return;
    this.state = to; this.epoch++; this.probesInFlight = 0; this.probeSuccesses = 0;
    if (to === "open") log("warn", "upstream circuit opened: calls fail fast until it is probed again", { component: "upstream", service: this.service, consecutiveFailures: this.failures, openMs: this.settings.openMs });
    else log("info", to === "closed" ? "upstream circuit closed" : "upstream circuit half-open: probing", { component: "upstream", service: this.service });
  }
}

export const isPermit = (p: BreakerPermit | { refusedForMs: number }): p is BreakerPermit => "epoch" in p;
/** Seconds for the Retry-After of a fail-fast answer: rounded up, at least 1. */
export const retryAfterSeconds = (ms: number): number => Math.max(1, Math.ceil(ms / 1000));
