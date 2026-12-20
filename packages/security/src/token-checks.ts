import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import type { JWTPayload } from "jose";
import { isBlockedAddress } from "./net.ts";
import { SecurityInitError, type AuthFailure } from "./errors.ts";
import { systemResolver, type Resolver } from "./keys.ts";
import type { SecurityObserver } from "./observer.ts";

/**
 * Checks that run AFTER a JWT was validated locally (signature, issuer, audience, lifetime, subject):
 *   1. a revocation list (by jti, or by subject + issued-before), from a file the operator controls and/or a shared Redis set;
 *   2. RFC 7662 token introspection at the identity provider, with a bounded cache that never outlives the token.
 * A rejection is an ordinary 401 for the client (no reason is disclosed); the reason is visible in logs and metrics only.
 */

// ---------------------------------------------------------------- configuration shapes

export interface RevocationSettings {
  /** absolute path of the JSON revocation file */
  file?: string;
  /** how often the file's modification time is checked (ms) */
  reloadMs: number;
  /** shared revocation set: SISMEMBER <redisKey> <jti> */
  redisUrl?: string;
  redisKey: string;
  /** what a Redis failure means: closed (reject, default) or open (accept the locally validated token) */
  onFailure: "closed" | "open";
}

export interface IntrospectionSettings {
  uri: URL;
  clientId: string;
  /** the client secret (from an environment variable or a secret file; never written to a configuration file) */
  clientSecret: string;
  timeoutMs: number;
  cacheTtlMs: number;
  negativeCacheTtlMs: number;
  cacheMaxEntries: number;
  onFailure: "closed" | "open";
  caFile?: string;
  loopbackAllowed: boolean;
  privateAllowed: boolean;
}

export interface TokenChecksSettings { revocation?: RevocationSettings; introspection?: IntrospectionSettings }

// ---------------------------------------------------------------- revocation list

export interface RevocationList { jti: ReadonlySet<string>; subjects: ReadonlyMap<string, number> }

export const REVOCATION_LIMITS = { maxBytes: 4 * 1024 * 1024, maxJti: 100_000, maxSubjects: 10_000, maxLength: 512 } as const;

/** Parses a revocation file strictly: { "jti": [..], "subjects": [{ "sub", "issuedBefore" }] }. Throws an Error naming the problem. */
export function parseRevocationList(text: string): RevocationList {
  if (Buffer.byteLength(text) > REVOCATION_LIMITS.maxBytes) throw new Error(`the revocation file is larger than ${REVOCATION_LIMITS.maxBytes} bytes`);
  let v: unknown;
  try { v = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { throw new Error("the revocation file is not valid JSON"); }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("the revocation file must be a JSON object");
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== "jti" && k !== "subjects") throw new Error(`unknown key "${k.slice(0, 40)}" (only "jti" and "subjects" are allowed)`);
  const str = (x: unknown, what: string): string => {
    if (typeof x !== "string" || x.length === 0 || x.length > REVOCATION_LIMITS.maxLength) throw new Error(`${what} must be a non-empty string of at most ${REVOCATION_LIMITS.maxLength} characters`);
    return x;
  };
  const jti = new Set<string>();
  if (o["jti"] !== undefined) {
    if (!Array.isArray(o["jti"])) throw new Error('"jti" must be a list of strings');
    if (o["jti"].length > REVOCATION_LIMITS.maxJti) throw new Error(`"jti" has more than ${REVOCATION_LIMITS.maxJti} entries`);
    for (const x of o["jti"]) jti.add(str(x, "every jti"));
  }
  const subjects = new Map<string, number>();
  if (o["subjects"] !== undefined) {
    if (!Array.isArray(o["subjects"])) throw new Error('"subjects" must be a list');
    if (o["subjects"].length > REVOCATION_LIMITS.maxSubjects) throw new Error(`"subjects" has more than ${REVOCATION_LIMITS.maxSubjects} entries`);
    for (const e of o["subjects"]) {
      if (typeof e !== "object" || e === null || Array.isArray(e)) throw new Error("every subject entry must be an object");
      const r = e as Record<string, unknown>;
      for (const k of Object.keys(r)) if (k !== "sub" && k !== "issuedBefore") throw new Error(`unknown key "${k.slice(0, 40)}" in a subject entry (only "sub" and "issuedBefore")`);
      const sub = str(r["sub"], "every subject entry's sub");
      const cut = toEpochSeconds(r["issuedBefore"]);
      if (cut === undefined) throw new Error(`the issuedBefore of subject entries must be epoch seconds or an RFC 3339 time with a zone`);
      subjects.set(sub, Math.max(cut, subjects.get(sub) ?? -Infinity)); // listed twice: the later cut-off
    }
  }
  return { jti, subjects };
}

function toEpochSeconds(x: unknown): number | undefined {
  if (typeof x === "number") return Number.isInteger(x) && x >= 0 ? x : undefined;
  if (typeof x !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i.test(x)) return undefined;
  const ms = Date.parse(x);
  return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
}

/** The verdict of the shared contract: a listed jti, or a listed subject whose token has no iat or was issued strictly before the cut-off. */
export function isRevoked(list: RevocationList, claims: { sub?: unknown; jti?: unknown; iat?: unknown }): boolean {
  if (typeof claims.jti === "string" && list.jti.has(claims.jti)) return true;
  if (typeof claims.sub === "string") {
    const cut = list.subjects.get(claims.sub);
    if (cut !== undefined) return typeof claims.iat !== "number" || claims.iat < cut;
  }
  return false;
}

/**
 * The revocation file, reloaded on change: its modification time and size are checked at most every `reloadMs`. A replacement that
 * cannot be read or is invalid is ignored (the last good list keeps applying, a warning is logged): a bad edit never clears the list.
 */
export class RevocationFile {
  private list: RevocationList = { jti: new Set(), subjects: new Map() };
  private stamp = "";
  private checkedAt = 0;
  private rejected = "";
  reloads = 0;
  private readonly file: string;
  private readonly reloadMs: number;
  private readonly now: () => number;
  private readonly warn: (msg: string) => void;
  constructor(file: string, reloadMs: number, deps: { now?: () => number; warn?: (msg: string) => void } = {}) {
    this.file = file; this.reloadMs = reloadMs; this.now = deps.now ?? Date.now; this.warn = deps.warn ?? (() => undefined);
  }
  private stampOf(): string { const st = statSync(this.file); if (!st.isFile()) throw new Error("not a regular file"); return `${st.mtimeMs}:${st.size}`; }
  /** Start-up: the file must exist and be valid. */
  init(): void {
    try { const stamp = this.stampOf(); this.list = parseRevocationList(readFileSync(this.file, "utf8")); this.stamp = stamp; this.checkedAt = this.now(); this.reloads++; }
    catch (e) { throw new SecurityInitError(`revocation file rejected (${this.file}): ${(e as Error).message}`, false); }
  }
  current(): RevocationList {
    const now = this.now();
    if (now - this.checkedAt >= this.reloadMs) {
      this.checkedAt = now;
      let stamp = "";
      try { stamp = this.stampOf(); } catch { if (this.rejected !== "missing") { this.rejected = "missing"; this.warn("the revocation file cannot be read: the last loaded list stays in force"); } }
      if (stamp && stamp !== this.stamp && stamp !== this.rejected) {
        try { this.list = parseRevocationList(readFileSync(this.file, "utf8")); this.stamp = stamp; this.rejected = ""; this.reloads++; }
        catch (e) { this.rejected = stamp; this.warn(`the changed revocation file was rejected (${(e as Error).message}): the last loaded list stays in force`); }
      }
    }
    return this.list;
  }
  size(): { jti: number; subjects: number } { return { jti: this.list.jti.size, subjects: this.list.subjects.size }; }
}

/** The part of a Redis client the shared revocation set needs (ioredis satisfies it). */
export interface RevocationRedis { sismember(key: string, member: string): Promise<number>; disconnect?(): void; quit?(): Promise<unknown> }

export async function connectRevocationRedis(url: string): Promise<RevocationRedis> {
  type IoRedisMod = { Redis?: new (u: string, o: Record<string, unknown>) => RevocationRedis & { connect(): Promise<void>; disconnect(): void }; default?: IoRedisMod["Redis"] };
  let mod: IoRedisMod;
  try { mod = (await import("ioredis" as string)) as IoRedisMod; } catch { throw new SecurityInitError('the shared revocation set needs the ioredis package (npm install ioredis), the client rate limiting with provider "redis" uses', false); }
  const Redis = (mod.Redis ?? mod.default)!;
  const client = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false, commandTimeout: 250, connectTimeout: 2000, retryStrategy: (n: number) => Math.min(n * 200, 2000) });
  try { await client.connect(); } catch (e) { client.disconnect(); throw new SecurityInitError(`cannot connect to Redis for the revocation set (${(e as Error).name})`, true); }
  return client;
}

// ---------------------------------------------------------------- introspection

export type IntrospectionVerdict = { kind: "active"; exp?: number; sub?: string } | { kind: "inactive" } | { kind: "failure"; code: string };

export interface IntrospectionDeps { resolver?: Resolver; now?: () => number }

/** Sends one RFC 7662 request. The address policy is that of the JWKS client: validated, pinned, no redirects, bounded time and size. */
export async function introspect(s: IntrospectionSettings, token: string, deps: IntrospectionDeps = {}): Promise<IntrospectionVerdict> {
  const host = s.uri.hostname.replace(/^\[|\]$/g, "");
  let targets: Array<{ address: string; family: 4 | 6 }>;
  if (isIP(host)) {
    if (isBlockedAddress(host, s.loopbackAllowed, s.privateAllowed)) return { kind: "failure", code: "blocked_address" };
    targets = [{ address: host, family: isIP(host) as 4 | 6 }];
  } else {
    let addrs: Array<{ address: string; family: number }>;
    try { addrs = await (deps.resolver ?? systemResolver)(host); } catch { return { kind: "failure", code: "dns" }; }
    if (addrs.length === 0) return { kind: "failure", code: "dns" };
    for (const a of addrs) if (isBlockedAddress(a.address, s.loopbackAllowed, s.privateAllowed)) return { kind: "failure", code: "blocked_address" };
    targets = addrs.map((a) => ({ address: a.address, family: (a.family === 6 ? 6 : 4) as 4 | 6 })).sort((a, b) => a.family - b.family);
  }
  const target = targets[0]!;
  let ca: Buffer | undefined;
  if (s.caFile) { try { ca = readFileSync(s.caFile); } catch { return { kind: "failure", code: "tls" }; } }
  const form = (x: string): string => encodeURIComponent(x).replace(/%20/g, "+");
  const body = `token=${form(token)}&token_type_hint=access_token`;
  const basic = Buffer.from(`${form(s.clientId)}:${form(s.clientSecret)}`).toString("base64");
  const mod = s.uri.protocol === "https:" ? https : http;
  return new Promise<IntrospectionVerdict>((resolve) => {
    let settled = false;
    const done = (v: IntrospectionVerdict): void => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
    const req = mod.request({
      protocol: s.uri.protocol, hostname: host, port: s.uri.port || undefined, path: `${s.uri.pathname}${s.uri.search}`, method: "POST", agent: false,
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", authorization: `Basic ${basic}`, "content-length": Buffer.byteLength(body), "user-agent": "pso-security" },
      servername: isIP(host) ? undefined : host, ...(ca ? { ca } : {}),
      lookup: (_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) => (o?.all ? cb(null, [{ address: target.address, family: target.family }]) : cb(null, target.address, target.family)),
    } as https.RequestOptions, (res) => {
      const status = res.statusCode ?? 0;
      if (status !== 200) { res.resume(); return done({ kind: "failure", code: status >= 300 && status < 400 ? "redirect" : `status_${status}` }); }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => { size += c.length; if (size > 65_536) { req.destroy(); done({ kind: "failure", code: "too_large" }); } else chunks.push(c); });
      res.on("end", () => {
        let json: unknown;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return done({ kind: "failure", code: "invalid_response" }); }
        if (typeof json !== "object" || json === null || Array.isArray(json)) return done({ kind: "failure", code: "invalid_response" });
        const o = json as Record<string, unknown>;
        if (o["active"] === false) return done({ kind: "inactive" });
        if (o["active"] !== true) return done({ kind: "failure", code: "invalid_response" });
        done({ kind: "active", ...(typeof o["exp"] === "number" ? { exp: o["exp"] } : {}), ...(typeof o["sub"] === "string" ? { sub: o["sub"] } : {}) });
      });
      res.on("error", () => done({ kind: "failure", code: "network" }));
    });
    const timer = setTimeout(() => { req.destroy(); done({ kind: "failure", code: "timeout" }); }, s.timeoutMs);
    req.on("error", (e) => {
      const code = String((e as NodeJS.ErrnoException).code ?? "");
      done({ kind: "failure", code: /CERT|SELF_SIGNED|UNABLE_TO_(VERIFY|GET)|ERR_TLS|HOSTNAME_MISMATCH|DEPTH_ZERO|ALTNAME/.test(code) ? "tls" : "network" });
    });
    req.end(body);
  });
}

interface CacheEntry { active: boolean; expiresAt: number }

/** Bounded cache of introspection results keyed by the SHA-256 of the token. Entries never outlive the token (nor the response's exp). */
export class IntrospectionCache {
  private readonly map = new Map<string, CacheEntry>();
  private readonly max: number;
  constructor(max: number) { this.max = max; }
  get(key: string, now: number): CacheEntry | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (e.expiresAt <= now) { this.map.delete(key); return undefined; }
    return e;
  }
  set(key: string, e: CacheEntry, now: number): void {
    if (e.expiresAt <= now) return;
    this.map.delete(key);
    if (this.map.size >= this.max) {
      for (const [k, v] of this.map) if (v.expiresAt <= now) this.map.delete(k);
      while (this.map.size >= this.max) this.map.delete(this.map.keys().next().value!); // oldest first
    }
    this.map.set(key, e);
  }
  get size(): number { return this.map.size; }
}

/** The time (ms since epoch) a result may be served until: the smaller of the configured TTL, the token's exp and the response's exp. */
export function cacheUntil(now: number, ttlMs: number, tokenExp: number | undefined, responseExp?: number): number {
  let until = now + ttlMs;
  if (typeof tokenExp === "number") until = Math.min(until, tokenExp * 1000);
  if (typeof responseExp === "number") until = Math.min(until, responseExp * 1000);
  return until;
}

// ---------------------------------------------------------------- the checks together

export class TokenChecks {
  private readonly settings: TokenChecksSettings;
  private readonly now: () => number;
  private readonly deps: IntrospectionDeps;
  private readonly observer: SecurityObserver | undefined;
  private file: RevocationFile | undefined;
  private redis: RevocationRedis | undefined;
  private readonly cache: IntrospectionCache | undefined;
  private readonly inflight = new Map<string, Promise<IntrospectionVerdict>>();
  readonly counters = { revoked: 0, inactive: 0, introspectionFailures: 0, introspectionCalls: 0, cacheHits: 0, failOpen: 0 };

  constructor(settings: TokenChecksSettings, deps: IntrospectionDeps & { observer?: SecurityObserver; redis?: RevocationRedis } = {}) {
    this.settings = settings; this.now = deps.now ?? Date.now; this.deps = deps; this.observer = deps.observer;
    if (deps.redis) this.redis = deps.redis;
    this.cache = settings.introspection ? new IntrospectionCache(settings.introspection.cacheMaxEntries) : undefined;
  }

  get enabled(): boolean { return this.settings.revocation !== undefined || this.settings.introspection !== undefined; }

  async init(): Promise<void> {
    const r = this.settings.revocation;
    if (r?.file) { this.file = new RevocationFile(r.file, r.reloadMs, { now: this.now, warn: (m) => this.observer?.onTokenCheck?.({ type: "token_check_warning", message: m }) }); this.file.init(); }
    if (r?.redisUrl && !this.redis) this.redis = await connectRevocationRedis(r.redisUrl);
  }

  /** undefined = accepted; otherwise the (log-only) reason the token is refused. */
  async check(token: string, payload: JWTPayload): Promise<AuthFailure | undefined> {
    const r = this.settings.revocation;
    if (this.file && isRevoked(this.file.current(), payload)) { this.counters.revoked++; return "revoked"; }
    if (this.redis && r && typeof payload.jti === "string") {
      let member: number | undefined;
      try { member = await this.redis.sismember(r.redisKey, payload.jti); } catch { member = undefined; }
      if (member === undefined) {
        this.observer?.onTokenCheck?.({ type: "token_check_warning", message: `the shared revocation set could not be read (on failure: ${r.onFailure})` });
        if (r.onFailure === "closed") return "revocation_unavailable";
        this.counters.failOpen++;
      } else if (member === 1) { this.counters.revoked++; return "revoked"; }
    }
    const s = this.settings.introspection;
    if (!s) return undefined;
    const key = createHash("sha256").update(token).digest("hex");
    const now = this.now();
    const hit = this.cache!.get(key, now);
    if (hit) { this.counters.cacheHits++; if (hit.active) return undefined; this.counters.inactive++; return "inactive"; }
    let p = this.inflight.get(key);
    if (!p) {
      this.counters.introspectionCalls++;
      p = introspect(s, token, this.deps).finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    const v = await p;
    const after = this.now();
    if (v.kind === "active" && v.sub !== undefined && v.sub !== payload.sub) { this.counters.inactive++; return "inactive"; } // the endpoint speaks of another subject
    if (v.kind === "active") { this.cache!.set(key, { active: true, expiresAt: cacheUntil(after, s.cacheTtlMs, payload.exp, v.exp) }, after); return undefined; }
    if (v.kind === "inactive") { this.cache!.set(key, { active: false, expiresAt: cacheUntil(after, s.negativeCacheTtlMs, payload.exp) }, after); this.counters.inactive++; return "inactive"; }
    this.counters.introspectionFailures++;
    this.observer?.onTokenCheck?.({ type: "token_check_warning", message: `token introspection failed (${v.code}; on failure: ${s.onFailure})` });
    if (s.onFailure === "open") { this.counters.failOpen++; return undefined; }
    return "introspection_unavailable";
  }

  describe(): Record<string, unknown> {
    const r = this.settings.revocation, s = this.settings.introspection;
    return {
      revocation: r ? { file: r.file ?? null, reloadSeconds: r.reloadMs / 1000, entries: this.file?.size() ?? null, redis: r.redisUrl ? { key: r.redisKey, onFailure: r.onFailure } : null } : null,
      introspection: s ? { host: s.uri.host, path: s.uri.pathname, clientId: s.clientId, timeoutMs: s.timeoutMs, cacheTtlSeconds: s.cacheTtlMs / 1000, negativeCacheTtlSeconds: s.negativeCacheTtlMs / 1000, cacheMaxEntries: s.cacheMaxEntries, cached: this.cache?.size ?? 0, onFailure: s.onFailure } : null,
      counters: { ...this.counters },
    };
  }

  close(): void { const r = this.redis; this.redis = undefined; if (r) { try { r.disconnect?.(); } catch { /* closing */ } } }
}
