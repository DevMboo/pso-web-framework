import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { envLayer, resolveConfig, type Layers } from "@pso/core";
import { SecurityConfigError, type ConfigIssue } from "./errors.ts";
import { isBlockedAddress, isLoopbackHost } from "./net.ts";
import { systemResolver, type Resolver } from "./keys.ts";

/**
 * Service credentials for outbound calls: OAuth 2.0 client credentials (RFC 6749 §4.4) and token exchange (RFC 8693).
 *
 * The service authenticates itself to the identity provider with its own client id and secret and receives an access token for a
 * downstream service, either on its own behalf (client credentials) or on behalf of the caller (token exchange: the caller's token is the
 * subject token, the issued token is scoped / audienced for the downstream service). The token endpoint is reached with the address
 * policy of the JWKS and introspection clients: https (loopback http only outside production), no credentials in the URL, private
 * addresses only when approved, the address validated and pinned, no redirects, bounded time and size.
 *
 * Tokens are cached by the SHA-256 of their request (never by a raw token) until `expires_in` minus a skew, so a token is renewed
 * before it expires; concurrent calls share one request (single flight); failures are not cached and an expired token is never used.
 * Nothing here logs or returns the client secret, the subject token or an issued token.
 */

export const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
export const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

export interface OAuthClientSettings {
  tokenUri: URL;
  clientId: string;
  /** from an environment variable or a secret file; never from a configuration file */
  clientSecret: string;
  authMethod: "client_secret_basic" | "client_secret_post";
  timeoutMs: number;
  refreshSkewMs: number;
  cacheMaxEntries: number;
  caFile?: string;
  loopbackAllowed: boolean;
  privateAllowed: boolean;
}

/** What the downstream token is requested for. */
export interface TokenRequestParams { scope?: string; audience?: string; resource?: string }

export type TokenFailureCode = "timeout" | "network" | "tls" | "redirect" | "invalid_response" | "token_type" | "too_large" | "blocked_address" | "dns" | `status_${number}`;

/** A token could not be obtained. `code` and `oauthError` are safe to log; neither ever contains a secret or a token. */
export class ServiceTokenError extends Error {
  readonly code: TokenFailureCode;
  readonly oauthError: string | undefined;
  constructor(code: TokenFailureCode, oauthError?: string) {
    super(`the service token could not be obtained (${code}${oauthError ? `, ${oauthError}` : ""})`);
    this.name = "ServiceTokenError"; this.code = code; this.oauthError = oauthError;
  }
}

// ---------------------------------------------------------------- configuration

const ENV_ALIASES: Record<string, string> = {
  PSO_OAUTH_TOKEN_URI: "security.oauthClient.uri",
  PSO_OAUTH_CLIENT_ID: "security.oauthClient.clientId",
  PSO_OAUTH_CLIENT_SECRET: "security.oauthClient.clientSecret",
  PSO_OAUTH_CLIENT_SECRET_FILE: "security.oauthClient.clientSecretFile",
  PSO_OAUTH_AUTH_METHOD: "security.oauthClient.authMethod",
  PSO_OAUTH_TIMEOUT_MS: "security.oauthClient.timeoutMs",
  PSO_OAUTH_REFRESH_SKEW_SECONDS: "security.oauthClient.refreshSkewSeconds",
  PSO_OAUTH_CACHE_MAX_ENTRIES: "security.oauthClient.cacheMaxEntries",
  PSO_OAUTH_CA_FILE: "security.oauthClient.caFile",
  PSO_OAUTH_PRIVATE_HOSTS: "security.oauthClient.privateHosts",
};
const NUMERIC = new Set(["PSO_OAUTH_TIMEOUT_MS", "PSO_OAUTH_REFRESH_SKEW_SECONDS", "PSO_OAUTH_CACHE_MAX_ENTRIES"]);
const O = "security.oauthClient";

function readJson(file: string, issues: ConfigIssue[]): Record<string, unknown> | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const v = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as unknown;
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("must be a JSON object");
    return v as Record<string, unknown>;
  } catch (e) { issues.push({ code: "PSO_SEC_CONFIG_FILE", message: `cannot read ${file}: ${(e as Error).message}` }); return undefined; }
}
function nest(flat: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [path, v] of Object.entries(flat)) {
    const parts = path.split(".");
    if (parts.some((p) => p === "__proto__" || p === "constructor" || p === "prototype")) continue;
    let cur = out;
    for (const p of parts.slice(0, -1)) { if (typeof cur[p] !== "object" || cur[p] === null) cur[p] = {}; cur = cur[p] as Record<string, unknown>; }
    cur[parts[parts.length - 1]!] = v;
  }
  return out;
}
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.split(",") : []).map((x) => x.trim()).filter(Boolean);
const HOST_PORT = /^(\[[0-9a-f:]+\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?):\d{1,5}$/;

/**
 * The service's OAuth client (`security.oauthClient.*`, `PSO_OAUTH_*`). Precedence as for the rest of the security configuration:
 * pso.config.json < pso.config.<environment>.json < PSO_CFG_* < PSO_OAUTH_*. Returns undefined when no token endpoint is configured.
 * Every problem is collected and thrown together as a SecurityConfigError; no message contains the client secret.
 * A literal client secret in a configuration file is refused (PSO_CONFIG_PLAINTEXT_SECRET): environment, `${env:NAME}` or clientSecretFile.
 */
export function loadOAuthClientConfig(opts: { projectDir?: string; env?: NodeJS.ProcessEnv; environment?: string }): OAuthClientSettings | undefined {
  const env = opts.env ?? process.env;
  const environment = opts.environment ?? env["PSO_ENV"] ?? env["NODE_ENV"] ?? "development";
  const issues: ConfigIssue[] = [];
  const layers: Layers = {};
  if (opts.projectDir) {
    const base = readJson(join(opts.projectDir, "pso.config.json"), issues);
    if (base) layers.service = { source: "pso.config.json", values: base };
    const envFile = readJson(join(opts.projectDir, `pso.config.${environment}.json`), issues);
    if (envFile) layers["environment-file"] = { source: `pso.config.${environment}.json`, values: envFile };
  }
  const flat: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(envLayer(env))) if (k.startsWith(`${O}.`)) flat[k] = v;
  for (const [v, key] of Object.entries(ENV_ALIASES)) {
    const raw = env[v];
    if (raw === undefined || raw === "") continue;
    if (!NUMERIC.has(v)) { flat[key] = raw; continue; }
    if (/^\d+$/.test(raw.trim())) flat[key] = Number(raw); else issues.push({ code: "PSO_SEC_NUMBER", key, message: `${v} must be a whole number` });
  }
  if (Object.keys(flat).length) layers["environment-variables"] = { source: "environment", values: nest(flat) };
  const resolved = resolveConfig(layers);
  for (const d of resolved.diagnostics) if (d.severity === "error" && (d.message.includes(`"${O}.`) || d.code === "PSO_CONFIG_PLAINTEXT_SECRET" && d.message.includes(O))) issues.push({ code: d.code, message: d.message });

  const g = (key: string): unknown => {
    const v = resolved.values.get(key)?.value;
    if (typeof v !== "string") return v;
    const m = /^\$\{(env|secret|file):([A-Za-z0-9_./-]+)\}$/.exec(v);
    if (!m) return v;
    if (m[1] !== "env") { issues.push({ code: "PSO_SEC_REF_UNSUPPORTED", key, message: "only ${env:NAME} references are supported for security settings" }); return undefined; }
    const val = env[m[2]!];
    if (val === undefined || val === "") { issues.push({ code: "PSO_SEC_ENV_MISSING", key, message: `environment variable ${m[2]} (referenced here) is not set` }); return undefined; }
    return val;
  };
  const n = (k: string, d: number, min: number, max: number): number => {
    const v = resolved.values.get(k)?.value;
    if (v === undefined) return d;
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) { issues.push({ code: "PSO_SEC_NUMBER", key: k, message: `must be a whole number from ${min} to ${max}` }); return d; }
    return v;
  };
  const abs = (p: string): string => (isAbsolute(p) || !opts.projectDir ? p : resolve(opts.projectDir, p));

  const uriRaw = g(`${O}.uri`);
  if (uriRaw === undefined || uriRaw === "") {
    for (const k of resolved.values.keys()) if (k.startsWith(`${O}.`)) issues.push({ code: "PSO_SEC_OAUTH", key: k, message: `has no effect without ${O}.uri (PSO_OAUTH_TOKEN_URI)` });
    if (issues.length) throw new SecurityConfigError(issues);
    return undefined;
  }
  const K = `${O}.uri`;
  let uri: URL | undefined;
  try { uri = new URL(String(uriRaw)); } catch { issues.push({ code: "PSO_SEC_OAUTH_URI", key: K, message: "not a valid URL" }); }
  let loopbackAllowed = false, privateAllowed = false;
  if (uri) {
    const host = uri.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const loopback = isLoopbackHost(uri.hostname);
    loopbackAllowed = loopback && environment !== "production";
    const approved = list(g(`${O}.privateHosts`)).map((h) => h.toLowerCase());
    for (const a of approved) if (!HOST_PORT.test(a)) issues.push({ code: "PSO_SEC_OAUTH_PRIVATE_HOST", key: `${O}.privateHosts`, message: `"${a.slice(0, 80)}" is not host:port (the port is required; wildcards, schemes and paths are not accepted)` });
    privateAllowed = uri.protocol === "https:" && approved.includes(`${uri.hostname.toLowerCase()}:${uri.port || "443"}`);
    if (uri.username || uri.password) { issues.push({ code: "PSO_SEC_OAUTH_URI", key: K, message: "credentials in the URL are not allowed (use the client id and the client secret)" }); uri = undefined; }
    else if (uri.hash) { issues.push({ code: "PSO_SEC_OAUTH_URI", key: K, message: "a fragment is not allowed in the token endpoint" }); uri = undefined; }
    else if (uri.protocol !== "https:" && !(uri.protocol === "http:" && loopbackAllowed)) { issues.push({ code: "PSO_SEC_OAUTH_INSECURE", key: K, message: uri.protocol === "http:" && loopback ? "http to loopback is a development-only exception and is disabled in production" : "the token endpoint must use https" }); uri = undefined; }
    else if (isIP(host) && isBlockedAddress(host, loopbackAllowed, privateAllowed)) { issues.push({ code: "PSO_SEC_OAUTH_HOST", key: K, message: `the token endpoint host is a private, link-local, metadata or otherwise blocked address (approve a private identity provider explicitly: ${O}.privateHosts / PSO_OAUTH_PRIVATE_HOSTS = host:port)` }); uri = undefined; }
  }
  const clientId = g(`${O}.clientId`);
  // eslint-disable-next-line no-control-regex
  if (typeof clientId !== "string" || clientId === "" || clientId.length > 256 || /[\u0000-\u001f\u007f]/.test(clientId)) issues.push({ code: "PSO_SEC_OAUTH_CLIENT", key: `${O}.clientId`, message: "the client id is required (PSO_OAUTH_CLIENT_ID), at most 256 characters" });
  const secretInline = g(`${O}.clientSecret`), secretFile = g(`${O}.clientSecretFile`);
  let secret: string | undefined;
  if (secretInline !== undefined && secretFile !== undefined) issues.push({ code: "PSO_SEC_OAUTH_CLIENT", key: `${O}.clientSecret`, message: "configure the client secret once: PSO_OAUTH_CLIENT_SECRET (environment) or PSO_OAUTH_CLIENT_SECRET_FILE, not both" });
  else if (typeof secretFile === "string" && secretFile !== "") {
    let text = "";
    try { const f = abs(secretFile); const st = statSync(f); if (!st.isFile() || st.size > 4096) throw new Error(); text = readFileSync(f, "utf8").trim(); } catch { /* reported below */ }
    if (text === "") issues.push({ code: "PSO_SEC_OAUTH_CLIENT", key: `${O}.clientSecretFile`, message: `the client secret file is missing, unreadable, empty or larger than 4 KiB: ${secretFile}` });
    else secret = text;
  } else if (typeof secretInline === "string" && secretInline !== "") secret = secretInline;
  else if (!issues.some((i) => i.code === "PSO_CONFIG_PLAINTEXT_SECRET" || i.key === `${O}.clientSecret`)) issues.push({ code: "PSO_SEC_OAUTH_CLIENT", key: `${O}.clientSecret`, message: "the client secret is required: PSO_OAUTH_CLIENT_SECRET (environment) or PSO_OAUTH_CLIENT_SECRET_FILE" });
  const method = g(`${O}.authMethod`) ?? "client_secret_basic";
  if (method !== "client_secret_basic" && method !== "client_secret_post") issues.push({ code: "PSO_SEC_OAUTH_CLIENT", key: `${O}.authMethod`, message: 'must be "client_secret_basic" or "client_secret_post"' });
  let caFile: string | undefined;
  const caRaw = g(`${O}.caFile`);
  if (typeof caRaw === "string" && caRaw !== "") {
    caFile = abs(caRaw);
    let pem = "";
    try { pem = readFileSync(caFile, "utf8"); } catch { /* reported below */ }
    if (!/-----BEGIN CERTIFICATE-----/.test(pem) || /PRIVATE KEY/.test(pem)) issues.push({ code: "PSO_SEC_OAUTH_CA", key: `${O}.caFile`, message: `the certificate authority file is missing, unreadable, holds no PEM certificate or holds a private key: ${caRaw}` });
  }
  const timeoutMs = n(`${O}.timeoutMs`, 3000, 100, 30_000), skew = n(`${O}.refreshSkewSeconds`, 30, 0, 300), max = n(`${O}.cacheMaxEntries`, 1000, 1, 100_000);
  if (issues.length || !uri || typeof clientId !== "string" || !secret) throw new SecurityConfigError(issues.length ? issues : [{ code: "PSO_SEC_OAUTH", message: "the OAuth client is incomplete" }]);
  return { tokenUri: uri, clientId, clientSecret: secret, authMethod: method as OAuthClientSettings["authMethod"], timeoutMs, refreshSkewMs: skew * 1000, cacheMaxEntries: max, loopbackAllowed, privateAllowed, ...(caFile ? { caFile } : {}) };
}

/** A description safe to print (no secret). */
export function describeOAuthClient(s: OAuthClientSettings): Record<string, unknown> {
  return { tokenEndpoint: { host: s.tokenUri.host, path: s.tokenUri.pathname, https: s.tokenUri.protocol === "https:" }, clientId: s.clientId, clientSecret: "(set)", authMethod: s.authMethod, timeoutMs: s.timeoutMs, refreshSkewSeconds: s.refreshSkewMs / 1000, cacheMaxEntries: s.cacheMaxEntries };
}

/** RFC 6749 scope: space-separated NQCHAR tokens. */
export const isValidScope = (s: string): boolean => /^[\x21\x23-\x5b\x5d-\x7e]+( [\x21\x23-\x5b\x5d-\x7e]+)*$/.test(s);
/** RFC 8707 resource: an absolute URI without a fragment. */
export function isValidResource(s: string): boolean { try { const u = new URL(s); return !u.hash && !s.includes("#") && /^[a-z][a-z0-9+.-]*:/i.test(s); } catch { return false; } }
// eslint-disable-next-line no-control-regex
export const isValidAudience = (s: string): boolean => s.length > 0 && s.length <= 256 && !/[\u0000-\u001f\u007f]/.test(s);

// ---------------------------------------------------------------- the token request

export interface IssuedToken { accessToken: string; expiresInSeconds: number | undefined }
export interface TokenRequestDeps { resolver?: Resolver; now?: () => number }

const form = (x: string): string => encodeURIComponent(x).replace(/%20/g, "+");

/** Sends one token request (form-encoded POST). Throws ServiceTokenError. */
export async function requestToken(s: OAuthClientSettings, fields: Readonly<Record<string, string | undefined>>, deps: TokenRequestDeps = {}): Promise<IssuedToken> {
  const host = s.tokenUri.hostname.replace(/^\[|\]$/g, "");
  let target: { address: string; family: 4 | 6 };
  if (isIP(host)) {
    if (isBlockedAddress(host, s.loopbackAllowed, s.privateAllowed)) throw new ServiceTokenError("blocked_address");
    target = { address: host, family: isIP(host) as 4 | 6 };
  } else {
    let addrs: Array<{ address: string; family: number }>;
    try { addrs = await (deps.resolver ?? systemResolver)(host); } catch { throw new ServiceTokenError("dns"); }
    if (addrs.length === 0) throw new ServiceTokenError("dns");
    for (const a of addrs) if (isBlockedAddress(a.address, s.loopbackAllowed, s.privateAllowed)) throw new ServiceTokenError("blocked_address");
    const sorted = addrs.map((a) => ({ address: a.address, family: (a.family === 6 ? 6 : 4) as 4 | 6 })).sort((a, b) => a.family - b.family);
    target = sorted[0]!;
  }
  let ca: Buffer | undefined;
  if (s.caFile) { try { ca = readFileSync(s.caFile); } catch { throw new ServiceTokenError("tls"); } }
  const all: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== "") all[k] = v;
  const headers: Record<string, string | number> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json", "user-agent": "pso-security" };
  if (s.authMethod === "client_secret_post") { all["client_id"] = s.clientId; all["client_secret"] = s.clientSecret; }
  else headers["authorization"] = `Basic ${Buffer.from(`${form(s.clientId)}:${form(s.clientSecret)}`).toString("base64")}`;
  const body = Object.entries(all).map(([k, v]) => `${form(k)}=${form(v)}`).join("&");
  headers["content-length"] = Buffer.byteLength(body);
  const mod = s.tokenUri.protocol === "https:" ? https : http;
  return new Promise<IssuedToken>((resolveP, reject) => {
    let settled = false;
    const done = (v: IssuedToken | ServiceTokenError): void => { if (settled) return; settled = true; clearTimeout(timer); if (v instanceof ServiceTokenError) reject(v); else resolveP(v); };
    const req = mod.request({
      protocol: s.tokenUri.protocol, hostname: host, port: s.tokenUri.port || undefined, path: `${s.tokenUri.pathname}${s.tokenUri.search}`, method: "POST", agent: false, headers,
      servername: isIP(host) ? undefined : host, ...(ca ? { ca } : {}),
      lookup: (_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) => (o?.all ? cb(null, [{ address: target.address, family: target.family }]) : cb(null, target.address, target.family)),
    } as https.RequestOptions, (res) => {
      const status = res.statusCode ?? 0;
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => { size += c.length; if (size > 65_536) { req.destroy(); done(new ServiceTokenError("too_large")); } else chunks.push(c); });
      res.on("error", () => done(new ServiceTokenError("network")));
      res.on("end", () => {
        let json: unknown;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { json = undefined; }
        const o = typeof json === "object" && json !== null && !Array.isArray(json) ? (json as Record<string, unknown>) : undefined;
        if (status !== 200) {
          const err = typeof o?.["error"] === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(o["error"]) ? o["error"] : undefined; // error_description is never kept
          return done(new ServiceTokenError(status >= 300 && status < 400 ? "redirect" : `status_${status}`, err));
        }
        if (!o) return done(new ServiceTokenError("invalid_response"));
        const token = o["access_token"], type = o["token_type"], exp = o["expires_in"];
        if (typeof token !== "string" || token.length === 0 || token.length > 16_384 || !/^[\x21-\x7e]+$/.test(token)) return done(new ServiceTokenError("invalid_response"));
        if (typeof type !== "string" || type.toLowerCase() !== "bearer") return done(new ServiceTokenError("token_type"));
        if (exp !== undefined && (typeof exp !== "number" || !Number.isFinite(exp) || exp <= 0)) return done(new ServiceTokenError("invalid_response"));
        done({ accessToken: token, expiresInSeconds: exp as number | undefined });
      });
    });
    const timer = setTimeout(() => { req.destroy(); done(new ServiceTokenError("timeout")); }, s.timeoutMs);
    req.on("error", (e) => {
      const code = String((e as NodeJS.ErrnoException).code ?? "");
      done(new ServiceTokenError(/CERT|SELF_SIGNED|UNABLE_TO_(VERIFY|GET)|ERR_TLS|HOSTNAME_MISMATCH|DEPTH_ZERO|ALTNAME|ERR_SSL/.test(code) ? "tls" : "network"));
    });
    req.end(body);
  });
}

// ---------------------------------------------------------------- cache, refresh and single flight

interface Entry { token: string; usableUntil: number }

/** `exp` of a JWT payload, read WITHOUT verification (the inbound authentication verified it); undefined for anything else. */
export function unverifiedExp(token: string): number | undefined {
  const p = token.split(".");
  if (p.length !== 3) return undefined;
  try { const c = JSON.parse(Buffer.from(p[1]!, "base64url").toString("utf8")) as Record<string, unknown>; return typeof c["exp"] === "number" ? c["exp"] : undefined; } catch { return undefined; }
}

export class ServiceTokens {
  readonly settings: OAuthClientSettings;
  private readonly deps: TokenRequestDeps;
  private readonly now: () => number;
  private readonly cache = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<string>>();
  readonly counters = { requests: 0, cacheHits: 0, failures: 0 };

  constructor(settings: OAuthClientSettings, deps: TokenRequestDeps = {}) { this.settings = settings; this.deps = deps; this.now = deps.now ?? Date.now; }

  /** A token for the service itself (client credentials). */
  clientCredentials(p: TokenRequestParams = {}): Promise<string> {
    return this.obtain(["client_credentials", p.scope ?? "", p.audience ?? "", p.resource ?? ""], { grant_type: "client_credentials", scope: p.scope, audience: p.audience, resource: p.resource }, undefined);
  }

  /** The caller's token exchanged for one meant for the downstream service (RFC 8693). */
  exchange(subjectToken: string, p: TokenRequestParams = {}): Promise<string> {
    return this.obtain([TOKEN_EXCHANGE_GRANT, p.scope ?? "", p.audience ?? "", p.resource ?? "", subjectToken],
      { grant_type: TOKEN_EXCHANGE_GRANT, subject_token: subjectToken, subject_token_type: ACCESS_TOKEN_TYPE, audience: p.audience, resource: p.resource, scope: p.scope }, unverifiedExp(subjectToken));
  }

  private obtain(keyParts: string[], fields: Record<string, string | undefined>, subjectExp: number | undefined): Promise<string> {
    const key = createHash("sha256").update(keyParts.map((x) => `${x.length}:${x}`).join("|")).digest("hex");
    const now = this.now();
    const hit = this.cache.get(key);
    if (hit) { if (hit.usableUntil > now) { this.counters.cacheHits++; return Promise.resolve(hit.token); } this.cache.delete(key); }
    let p = this.inflight.get(key);
    if (!p) {
      this.counters.requests++;
      p = requestToken(this.settings, fields, this.deps).then((t) => {
        const at = this.now();
        let until = at + (t.expiresInSeconds ?? 60) * 1000 - this.settings.refreshSkewMs;
        if (subjectExp !== undefined) until = Math.min(until, subjectExp * 1000 - this.settings.refreshSkewMs);
        if (until > at) this.store(key, { token: t.accessToken, usableUntil: until }, at); // a lifetime within the skew is used once, not cached
        return t.accessToken;
      }, (e: unknown) => { this.counters.failures++; throw e instanceof ServiceTokenError ? e : new ServiceTokenError("network"); })
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return p;
  }

  private store(key: string, e: Entry, now: number): void {
    this.cache.delete(key);
    if (this.cache.size >= this.settings.cacheMaxEntries) {
      for (const [k, v] of this.cache) if (v.usableUntil <= now) this.cache.delete(k);
      while (this.cache.size >= this.settings.cacheMaxEntries) this.cache.delete(this.cache.keys().next().value!);
    }
    this.cache.set(key, e);
  }

  get size(): number { return this.cache.size; }
  describe(): Record<string, unknown> { return { ...describeOAuthClient(this.settings), cached: this.cache.size, counters: { ...this.counters } }; }
}
