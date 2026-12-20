import { existsSync, readFileSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { envLayer, resolveConfig, type Layers } from "@pso/core";
import { SecurityConfigError, type ConfigIssue } from "./errors.ts";
import { isBlockedAddress, isLoopbackHost } from "./net.ts";
import { parseRevocationList, type IntrospectionSettings, type RevocationSettings, type TokenChecksSettings } from "./token-checks.ts";

export const ASYMMETRIC_ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"] as const;
export type Algorithm = (typeof ASYMMETRIC_ALGORITHMS)[number];

export interface JwksSource {
  kind: "jwks";
  uri: URL;
  timeoutMs: number;
  cacheTtlMs: number;
  /** minimum time between refreshes triggered by unknown key ids */
  cooldownMs: number;
  /** how long cached keys may be served while refreshes keep failing */
  maxStaleMs: number;
  maxBytes: number;
  /** time allowed to establish the connection (TCP and TLS) of one attempt */
  connectTimeoutMs?: number;
  /** overall time the start-up key load may take, retries included; 0 = one attempt */
  initDeadlineMs?: number;
  /** the JWKS URI's own host:port was approved as a private identity provider: its private-network addresses are accepted */
  privateAllowed?: boolean;
  /** PEM bundle of the certificate authority to verify the endpoint with (a private CA) */
  caFile?: string;
  trustedHosts: string[];
  /** loopback http is allowed (never in production) */
  loopbackAllowed: boolean;
}
export interface PemSource { kind: "pem"; file: string }

export interface SecurityConfig {
  environment: string;
  authentication: {
    provider: "jwt" | "custom";
    issuer: string;
    audiences: string[];
    algorithms: Algorithm[];
    clockToleranceSeconds: number;
    maxTokenBytes: number;
    tokenType?: string;
    rolesClaim: string;
    permissionsClaim: string;
    key: JwksSource | PemSource;
    /** revocation list and RFC 7662 introspection, consulted after local validation (both opt-in; {} when neither is configured) */
    checks: TokenChecksSettings;
  };
  authorization: { defaultPolicy: "authenticated" };
  propagation: { forward: "bearer" | "none" };
}

export interface LoadOptions {
  /** the orchestrator project directory (where pso.config.json lives) */
  projectDir: string;
  env?: NodeJS.ProcessEnv;
  /** development | test | staging | production (default: PSO_ENV or development) */
  environment?: string;
}

const ENV_ALIASES: Record<string, string> = {
  PSO_JWT_ISSUER: "security.authentication.issuer",
  PSO_JWT_AUDIENCE: "security.authentication.audience",
  PSO_JWT_JWKS_URI: "security.authentication.jwks.uri",
  PSO_JWT_PUBLIC_KEY_FILE: "security.authentication.publicKey.file",
  PSO_JWT_ALGORITHMS: "security.authentication.algorithms",
  PSO_JWT_JWKS_PRIVATE_HOSTS: "security.authentication.jwks.privateHosts",
  PSO_JWT_JWKS_CA_FILE: "security.authentication.jwks.caFile",
  PSO_JWT_JWKS_TRUSTED_HOSTS: "security.authentication.jwks.trustedHosts",
  PSO_JWT_JWKS_TIMEOUT_MS: "security.authentication.jwks.timeoutMs",
  PSO_JWT_JWKS_CONNECT_TIMEOUT_MS: "security.authentication.jwks.connectTimeoutMs",
  PSO_JWT_JWKS_INIT_DEADLINE_MS: "security.authentication.jwks.initDeadlineMs",
  // RFC 7662 token introspection (opt-in). The client secret comes from the environment or a secret file, never from a configuration file.
  PSO_JWT_INTROSPECTION_URI: "security.authentication.introspection.uri",
  PSO_JWT_INTROSPECTION_CLIENT_ID: "security.authentication.introspection.clientId",
  PSO_JWT_INTROSPECTION_CLIENT_SECRET: "security.authentication.introspection.clientSecret",
  PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE: "security.authentication.introspection.clientSecretFile",
  PSO_JWT_INTROSPECTION_TIMEOUT_MS: "security.authentication.introspection.timeoutMs",
  PSO_JWT_INTROSPECTION_CACHE_TTL_SECONDS: "security.authentication.introspection.cacheTtlSeconds",
  PSO_JWT_INTROSPECTION_NEGATIVE_CACHE_TTL_SECONDS: "security.authentication.introspection.negativeCacheTtlSeconds",
  PSO_JWT_INTROSPECTION_CACHE_MAX_ENTRIES: "security.authentication.introspection.cacheMaxEntries",
  PSO_JWT_INTROSPECTION_ON_FAILURE: "security.authentication.introspection.onFailure",
  PSO_JWT_INTROSPECTION_CA_FILE: "security.authentication.introspection.caFile",
  PSO_JWT_INTROSPECTION_PRIVATE_HOSTS: "security.authentication.introspection.privateHosts",
  // revocation list (opt-in): a file the operator controls and/or a shared Redis set of revoked jti values
  PSO_JWT_REVOCATION_FILE: "security.authentication.revocation.file",
  PSO_JWT_REVOCATION_RELOAD_SECONDS: "security.authentication.revocation.reloadSeconds",
  PSO_JWT_REVOCATION_REDIS_URL: "security.authentication.revocation.redisUrl",
  PSO_JWT_REVOCATION_REDIS_KEY: "security.authentication.revocation.redisKey",
  PSO_JWT_REVOCATION_ON_FAILURE: "security.authentication.revocation.onFailure",
};
const NUMERIC_ALIASES = new Set(["PSO_JWT_JWKS_TIMEOUT_MS", "PSO_JWT_JWKS_CONNECT_TIMEOUT_MS", "PSO_JWT_JWKS_INIT_DEADLINE_MS", "PSO_JWT_INTROSPECTION_TIMEOUT_MS", "PSO_JWT_INTROSPECTION_CACHE_TTL_SECONDS", "PSO_JWT_INTROSPECTION_NEGATIVE_CACHE_TTL_SECONDS", "PSO_JWT_INTROSPECTION_CACHE_MAX_ENTRIES", "PSO_JWT_REVOCATION_RELOAD_SECONDS"]);
const LEGACY: Record<string, string> = {
  "security.jwt.issuer": "security.authentication.issuer",
  "security.jwt.audience": "security.authentication.audience",
  "security.jwt.jwksUri": "security.authentication.jwks.uri",
  "security.jwt.publicKeyFile": "security.authentication.publicKey.file",
  "security.jwt.algorithms": "security.authentication.algorithms",
};

function readJson(file: string, issues: ConfigIssue[]): Record<string, unknown> | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const v = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")) as unknown;
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("must be a JSON object");
    return v as Record<string, unknown>;
  } catch (e) {
    issues.push({ code: "PSO_SEC_CONFIG_FILE", message: `cannot read ${file}: ${(e as Error).message}` });
    return undefined;
  }
}

/** The authentication mode DECLARED in configuration. "custom" is the only way a project guard may replace the framework jwt guard. */
export interface AuthenticationMode { provider: "jwt" | "custom"; customProvider?: string; issues: ConfigIssue[] }
export function readAuthenticationMode(projectDir: string, env: NodeJS.ProcessEnv = process.env, environment?: string): AuthenticationMode {
  const issues: ConfigIssue[] = [];
  const envName = environment ?? env["PSO_ENV"] ?? "development";
  const files = [readJson(join(projectDir, "pso.config.json"), issues), readJson(join(projectDir, `pso.config.${envName}.json`), issues)];
  const pick = (name: string): string | undefined => {
    let found: string | undefined;
    for (const f of files) {
      const v = ((f?.["security"] as Record<string, unknown> | undefined)?.["authentication"] as Record<string, unknown> | undefined)?.[name];
      if (typeof v === "string" && v !== "") found = v; // later layers win
    }
    const fromEnv = env[name === "provider" ? "PSO_AUTH_PROVIDER" : "PSO_AUTH_CUSTOM_PROVIDER"];
    return fromEnv !== undefined && fromEnv !== "" ? fromEnv : found;
  };
  const raw = pick("provider") ?? "jwt";
  if (raw !== "jwt" && raw !== "custom") { issues.push({ code: "PSO_SEC_PROVIDER", key: "security.authentication.provider", message: `security.authentication.provider must be "jwt" or "custom" (got ${JSON.stringify(raw.slice(0, 40))})` }); return { provider: "jwt", issues }; }
  const customProvider = pick("customProvider");
  return { provider: raw, ...(customProvider ? { customProvider } : {}), issues };
}

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.split(",") : []).map((x) => x.trim()).filter(Boolean);

/**
 * Loads and validates the security configuration. Precedence, lowest to highest:
 *   defaults, pso.config.json, pso.config.<environment>.json, PSO_CFG_* variables, PSO_JWT_* variables.
 * Values may be `${env:NAME}` references; resolved values are never logged or returned by describe().
 * Every problem is collected and reported together; there is no insecure fallback.
 */
export function loadSecurityConfig(opts: LoadOptions): SecurityConfig {
  const env = opts.env ?? process.env;
  const environment = opts.environment ?? env["PSO_ENV"] ?? "development";
  const issues: ConfigIssue[] = [];
  const layers: Layers = {};

  const base = readJson(join(opts.projectDir, "pso.config.json"), issues);
  if (base) layers.service = { source: "pso.config.json", values: base };
  const envFile = readJson(join(opts.projectDir, `pso.config.${environment}.json`), issues);
  if (envFile) layers["environment-file"] = { source: `pso.config.${environment}.json`, values: envFile };
  const fromEnv: Record<string, unknown> = { ...envLayer(env) };
  const flat: Record<string, unknown> = {};
  for (const [v, key] of Object.entries(ENV_ALIASES)) {
    if (env[v] === undefined || env[v] === "") continue;
    if (!NUMERIC_ALIASES.has(v)) { flat[key] = env[v]; continue; }
    if (/^\d+$/.test(env[v]!.trim())) flat[key] = Number(env[v]); else issues.push({ code: "PSO_SEC_NUMBER", key, message: `${v} must be a whole number${v.endsWith("_MS") ? " of milliseconds" : v.endsWith("_SECONDS") ? " of seconds" : ""}` });
  }
  if (Object.keys(fromEnv).length || Object.keys(flat).length) layers["environment-variables"] = { source: "environment", values: nest({ ...flatten(fromEnv), ...flat }) };

  const resolved = resolveConfig(layers);
  for (const d of resolved.diagnostics) if (d.severity === "error") issues.push({ code: d.code, message: d.message });

  const refIssue = (key: string, name: string) => issues.push({ code: "PSO_SEC_ENV_MISSING", key, message: `environment variable ${name} (referenced here) is not set` });
  const get = (key: string): unknown => {
    let v = resolved.values.get(key)?.value;
    if (v === undefined) { const legacy = Object.entries(LEGACY).find(([, n]) => n === key)?.[0]; if (legacy) v = resolved.values.get(legacy)?.value; }
    const deref = (x: unknown): unknown => {
      if (typeof x !== "string") return x;
      const m = /^\$\{(env|secret|file):([A-Za-z0-9_./-]+)\}$/.exec(x);
      if (!m) return x;
      if (m[1] !== "env") { issues.push({ code: "PSO_SEC_REF_UNSUPPORTED", key, message: `only \${env:NAME} references are supported for security settings` }); return undefined; }
      const val = env[m[2]!];
      if (val === undefined || val === "") { refIssue(key, m[2]!); return undefined; }
      return val;
    };
    return Array.isArray(v) ? v.map(deref) : deref(v);
  };

  const issuer = String(get("security.authentication.issuer") ?? "");
  if (!issuer) issues.push({ code: "PSO_SEC_MISSING", key: "security.authentication.issuer", message: "issuer is required (PSO_JWT_ISSUER)" });
  const audiences = list(get("security.authentication.audience"));
  if (audiences.length === 0) issues.push({ code: "PSO_SEC_MISSING", key: "security.authentication.audience", message: "audience is required (PSO_JWT_AUDIENCE)" });

  const algRaw = list(get("security.authentication.algorithms"));
  const algorithms = (algRaw.length ? algRaw : ["ES256", "RS256"]) as Algorithm[];
  for (const a of algorithms) {
    if (!(ASYMMETRIC_ALGORITHMS as readonly string[]).includes(a)) issues.push({ code: "PSO_SEC_ALGORITHM", key: "security.authentication.algorithms", message: `unsupported algorithm "${a}": only asymmetric signature algorithms are accepted (${ASYMMETRIC_ALGORITHMS.join(", ")}); HS* and "none" are refused` });
  }

  const jwksRaw = get("security.authentication.jwks.uri");
  const pemRaw = get("security.authentication.publicKey.file");
  let key: JwksSource | PemSource | undefined;
  if (jwksRaw && pemRaw) issues.push({ code: "PSO_SEC_KEY_CONFLICT", message: "configure exactly one key source: jwks.uri or publicKey.file, not both" });
  else if (!jwksRaw && !pemRaw) issues.push({ code: "PSO_SEC_MISSING", message: "a key source is required: security.authentication.jwks.uri (PSO_JWT_JWKS_URI) or security.authentication.publicKey.file (PSO_JWT_PUBLIC_KEY_FILE)" });
  else if (jwksRaw) key = jwks(String(jwksRaw), issuer, environment, get, issues);
  else {
    const file = String(pemRaw);
    if (file.includes("\0")) issues.push({ code: "PSO_SEC_PEM_PATH", key: "security.authentication.publicKey.file", message: "the path contains a NUL byte" });
    else {
      const abs = isAbsolute(file) ? file : resolve(opts.projectDir, file);
      key = { kind: "pem", file: abs };
      if (!existsSync(abs) || !statSync(abs).isFile()) issues.push({ code: "PSO_SEC_PEM_PATH", key: "security.authentication.publicKey.file", message: `public key file not found or not a regular file: ${file}` });
    }
  }

  const checks = tokenChecks(environment, get, issues);
  if (issues.length || !key) throw new SecurityConfigError(issues);
  const num = (k: string, d: number) => { const v = resolved.values.get(k)?.value; return typeof v === "number" ? v : d; };
  const tokenType = get("security.authentication.tokenType");
  return {
    environment,
    authentication: {
      provider: "jwt", issuer, audiences, algorithms,
      clockToleranceSeconds: num("security.authentication.clockToleranceSeconds", 5), maxTokenBytes: num("security.authentication.maxTokenBytes", 8192),
      ...(typeof tokenType === "string" && tokenType ? { tokenType } : {}),
      rolesClaim: String(get("security.authentication.rolesClaim") ?? "roles"), permissionsClaim: String(get("security.authentication.permissionsClaim") ?? "permissions"),
      key, checks,
    },
    authorization: { defaultPolicy: "authenticated" },
    propagation: { forward: get("security.propagation.forward") === "none" ? "none" : "bearer" },
  };

  /** Revocation list and introspection settings. Every problem is collected; no message ever contains the client secret. */
  function tokenChecks(envName: string, g: (k: string) => unknown, out: ConfigIssue[]): TokenChecksSettings {
    const R = "security.authentication.revocation", I = "security.authentication.introspection";
    const isSet = (prefix: string): string[] => [...resolved.values.keys()].filter((k) => k.startsWith(`${prefix}.`));
    const n = (k: string, d: number): number => { const v = resolved.values.get(k)?.value; if (v === undefined) return d; if (typeof v !== "number" || !Number.isInteger(v)) { out.push({ code: "PSO_SEC_NUMBER", key: k, message: "must be a whole number" }); return d; } return v; };
    const abs = (p: string): string => (isAbsolute(p) ? p : resolve(opts.projectDir, p));
    const result: TokenChecksSettings = {};

    // ---- revocation list
    const revFile = g(`${R}.file`), redisUrl = g(`${R}.redisUrl`);
    if (revFile === undefined && redisUrl === undefined) {
      for (const k of isSet(R)) out.push({ code: "PSO_SEC_REVOCATION", key: k, message: `has no effect without ${R}.file (PSO_JWT_REVOCATION_FILE) or ${R}.redisUrl (PSO_JWT_REVOCATION_REDIS_URL)` });
    } else {
      const rev: RevocationSettings = { reloadMs: n(`${R}.reloadSeconds`, 5) * 1000, redisKey: String(g(`${R}.redisKey`) ?? "pso:revoked:jti"), onFailure: g(`${R}.onFailure`) === "open" ? "open" : "closed" };
      if (typeof revFile === "string" && revFile !== "") {
        const file = abs(revFile);
        rev.file = file;
        let text: string | undefined;
        try { if (!statSync(file).isFile()) throw new Error(); text = readFileSync(file, "utf8"); } catch { out.push({ code: "PSO_SEC_REVOCATION_FILE", key: `${R}.file`, message: `the revocation file is missing, unreadable or not a regular file: ${revFile}` }); }
        if (text !== undefined) { try { parseRevocationList(text); } catch (e) { out.push({ code: "PSO_SEC_REVOCATION_FILE", key: `${R}.file`, message: `the revocation file is invalid: ${(e as Error).message}` }); } }
      }
      if (typeof redisUrl === "string" && redisUrl !== "") {
        // same transport rule as the shared rate limit: rediss:// (TLS) for a non-local Redis in production. The URL is never echoed (it may carry a password).
        if (!/^rediss?:\/\//.test(redisUrl)) out.push({ code: "PSO_SEC_REVOCATION_REDIS", key: `${R}.redisUrl`, message: "must start with redis:// or rediss://" });
        else if (envName === "production" && redisUrl.startsWith("redis://") && !/^redis:\/\/([^@/]*@)?(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/.test(redisUrl)) out.push({ code: "PSO_SEC_REVOCATION_REDIS", key: `${R}.redisUrl`, message: "in production a non-local Redis must use rediss:// (TLS)" });
        else rev.redisUrl = redisUrl;
        if (!/^[A-Za-z0-9:._{}-]{1,200}$/.test(rev.redisKey)) out.push({ code: "PSO_SEC_REVOCATION_REDIS", key: `${R}.redisKey`, message: "must be 1 to 200 characters: letters, digits and : . _ { } -" });
      }
      result.revocation = rev;
    }

    // ---- introspection
    const uriRaw = g(`${I}.uri`);
    if (uriRaw === undefined || uriRaw === "") {
      for (const k of isSet(I)) if (k !== `${I}.uri`) out.push({ code: "PSO_SEC_INTROSPECTION", key: k, message: `has no effect without ${I}.uri (PSO_JWT_INTROSPECTION_URI)` });
      return result;
    }
    const K = `${I}.uri`;
    let uri: URL | undefined;
    try { uri = new URL(String(uriRaw)); } catch { out.push({ code: "PSO_SEC_INTROSPECTION_URI", key: K, message: "not a valid URL" }); }
    let loopbackAllowed = false, privateAllowed = false;
    if (uri) {
      const host = uri.hostname.replace(/^\[|\]$/g, "").toLowerCase();
      const loopback = isLoopbackHost(uri.hostname);
      loopbackAllowed = loopback && envName !== "production";
      const approved = list(g(`${I}.privateHosts`)).map((h) => h.toLowerCase());
      for (const a of approved) if (!/^(\[[0-9a-f:]+\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?):\d{1,5}$/.test(a)) out.push({ code: "PSO_SEC_INTROSPECTION_PRIVATE_HOST", key: `${I}.privateHosts`, message: `"${a.slice(0, 80)}" is not host:port (the port is required; wildcards, schemes and paths are not accepted)` });
      privateAllowed = uri.protocol === "https:" && approved.includes(`${uri.hostname.toLowerCase()}:${uri.port || "443"}`);
      if (uri.username || uri.password) { out.push({ code: "PSO_SEC_INTROSPECTION_URI", key: K, message: "credentials in the URL are not allowed (use clientId and the client secret)" }); uri = undefined; }
      else if (uri.protocol !== "https:" && !(uri.protocol === "http:" && loopbackAllowed)) { out.push({ code: "PSO_SEC_INTROSPECTION_INSECURE", key: K, message: uri.protocol === "http:" && loopback ? "http to loopback is a development-only exception and is disabled in production" : "the introspection endpoint must use https" }); uri = undefined; }
      else if (isIP(host) && isBlockedAddress(host, loopbackAllowed, privateAllowed)) { out.push({ code: "PSO_SEC_INTROSPECTION_HOST", key: K, message: `the introspection host is a private, link-local, metadata or otherwise blocked address (approve a private identity provider explicitly: ${I}.privateHosts / PSO_JWT_INTROSPECTION_PRIVATE_HOSTS = host:port)` }); uri = undefined; }
    }
    const clientId = g(`${I}.clientId`);
    if (typeof clientId !== "string" || clientId === "" || clientId.length > 256) out.push({ code: "PSO_SEC_INTROSPECTION_CLIENT", key: `${I}.clientId`, message: "the client id is required (PSO_JWT_INTROSPECTION_CLIENT_ID), at most 256 characters" });
    const secretInline = g(`${I}.clientSecret`), secretFile = g(`${I}.clientSecretFile`);
    let secret: string | undefined;
    if (secretInline !== undefined && secretFile !== undefined) out.push({ code: "PSO_SEC_INTROSPECTION_CLIENT", key: `${I}.clientSecret`, message: "configure the client secret once: PSO_JWT_INTROSPECTION_CLIENT_SECRET (environment) or PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE, not both" });
    else if (typeof secretFile === "string" && secretFile !== "") {
      let text = "";
      try { const f = abs(secretFile); if (!statSync(f).isFile() || statSync(f).size > 4096) throw new Error(); text = readFileSync(f, "utf8").trim(); } catch { /* reported below */ }
      if (text === "") out.push({ code: "PSO_SEC_INTROSPECTION_CLIENT", key: `${I}.clientSecretFile`, message: `the client secret file is missing, unreadable, empty or larger than 4 KiB: ${secretFile}` });
      else secret = text;
    } else if (typeof secretInline === "string" && secretInline !== "") secret = secretInline;
    else if (!issues.some((i) => i.key === `${I}.clientSecret` || /introspection\.clientSecret/.test(i.message))) out.push({ code: "PSO_SEC_INTROSPECTION_CLIENT", key: `${I}.clientSecret`, message: "the client secret is required: PSO_JWT_INTROSPECTION_CLIENT_SECRET (environment) or PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE" });
    let caFile: string | undefined;
    const caRaw = g(`${I}.caFile`);
    if (typeof caRaw === "string" && caRaw !== "") {
      caFile = abs(caRaw);
      let pem = "";
      try { pem = readFileSync(caFile, "utf8"); } catch { /* reported below */ }
      if (!/-----BEGIN CERTIFICATE-----/.test(pem) || /PRIVATE KEY/.test(pem)) out.push({ code: "PSO_SEC_INTROSPECTION_CA", key: `${I}.caFile`, message: `the certificate authority file is missing, unreadable, holds no PEM certificate or holds a private key: ${caRaw}` });
    }
    const timeoutMs = n(`${I}.timeoutMs`, 2000), ttl = n(`${I}.cacheTtlSeconds`, 60), negTtl = n(`${I}.negativeCacheTtlSeconds`, 300), max = n(`${I}.cacheMaxEntries`, 10_000);
    if (!uri || typeof clientId !== "string" || !secret) return result;
    const s: IntrospectionSettings = { uri, clientId, clientSecret: secret, timeoutMs, cacheTtlMs: ttl * 1000, negativeCacheTtlMs: negTtl * 1000, cacheMaxEntries: max, onFailure: g(`${I}.onFailure`) === "open" ? "open" : "closed", loopbackAllowed, privateAllowed, ...(caFile ? { caFile } : {}) };
    result.introspection = s;
    return result;
  }

  function jwks(raw: string, iss: string, envName: string, g: (k: string) => unknown, out: ConfigIssue[]): JwksSource | undefined {
    const K = "security.authentication.jwks.uri";
    let uri: URL;
    try { uri = new URL(raw); } catch { out.push({ code: "PSO_SEC_JWKS_URI", key: K, message: "not a valid URL" }); return undefined; }
    if (uri.username || uri.password) { out.push({ code: "PSO_SEC_JWKS_URI", key: K, message: "credentials in the URL are not allowed" }); return undefined; }
    const loopback = isLoopbackHost(uri.hostname);
    const loopbackAllowed = loopback && envName !== "production";
    if (uri.protocol !== "https:" && !(uri.protocol === "http:" && loopbackAllowed)) {
      out.push({ code: "PSO_SEC_JWKS_INSECURE", key: K, message: uri.protocol === "http:" && loopback ? "http to loopback is a development-only exception and is disabled in production" : "the JWKS endpoint must use https" });
      return undefined;
    }
    const host = uri.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    // a private identity provider is approved by naming it exactly: "host:port" of the JWKS URI. The approval covers that endpoint
    // only (https, pinned to the validated address, redirects refused as always); it is not a switch for private networks.
    const port = uri.port || "443";
    const approved = list(g("security.authentication.jwks.privateHosts")).map((h) => h.toLowerCase());
    for (const a of approved) if (!/^(\[[0-9a-f:]+\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?):\d{1,5}$/.test(a)) out.push({ code: "PSO_SEC_JWKS_PRIVATE_HOST", key: "security.authentication.jwks.privateHosts", message: `"${a.slice(0, 80)}" is not host:port (the port is required; wildcards, schemes and paths are not accepted)` });
    const privateAllowed = uri.protocol === "https:" && approved.includes(`${uri.hostname.toLowerCase()}:${port}`);
    if (isIP(host) && isBlockedAddress(host, loopbackAllowed, privateAllowed)) { out.push({ code: "PSO_SEC_JWKS_HOST", key: K, message: "the JWKS host is a private, link-local, metadata or otherwise blocked address (a private identity provider must be approved explicitly: security.authentication.jwks.privateHosts / PSO_JWT_JWKS_PRIVATE_HOSTS = host:port)" }); return undefined; }
    let caFile: string | undefined;
    const caRaw = g("security.authentication.jwks.caFile");
    if (typeof caRaw === "string" && caRaw !== "") {
      caFile = isAbsolute(caRaw) ? caRaw : resolve(opts.projectDir, caRaw);
      let pem = "";
      try { pem = readFileSync(caFile, "utf8"); } catch { /* reported below */ }
      if (!/-----BEGIN CERTIFICATE-----/.test(pem)) { out.push({ code: "PSO_SEC_JWKS_CA", key: "security.authentication.jwks.caFile", message: `the certificate authority file is missing, unreadable or contains no PEM certificate: ${caRaw}` }); return undefined; }
      if (/PRIVATE KEY/.test(pem)) { out.push({ code: "PSO_SEC_JWKS_CA", key: "security.authentication.jwks.caFile", message: "the certificate authority file contains a private key; only certificates belong in it" }); return undefined; }
    }
    const trusted = list(g("security.authentication.jwks.trustedHosts")).map((h) => h.toLowerCase());
    let issuerHost = "";
    try { issuerHost = new URL(iss).hostname.toLowerCase(); } catch { /* the issuer may be a plain identifier */ }
    if (!loopbackAllowed && host !== issuerHost && !trusted.includes(host)) {
      out.push({ code: "PSO_SEC_JWKS_HOST", key: K, message: `the JWKS host "${host}" is not bound to the issuer: it must equal the issuer's host or be listed in security.authentication.jwks.trustedHosts` });
      return undefined;
    }
    const n = (k: string, d: number) => { const v = resolved.values.get(k)?.value; return typeof v === "number" ? v : d; };
    return { kind: "jwks", uri, timeoutMs: n("security.authentication.jwks.timeoutMs", 3000), cacheTtlMs: n("security.authentication.jwks.cacheTtlSeconds", 600) * 1000, cooldownMs: 30_000, maxStaleMs: 3_600_000, maxBytes: 262_144, trustedHosts: trusted, loopbackAllowed, connectTimeoutMs: n("security.authentication.jwks.connectTimeoutMs", 2000), initDeadlineMs: n("security.authentication.jwks.initDeadlineMs", 20_000), privateAllowed, ...(caFile ? { caFile } : {}) };
  }
}

/** A description safe to print: no resolved credentials, only the shape of the configuration. */
export function describeConfig(c: SecurityConfig): Record<string, unknown> {
  const k = c.authentication.key;
  return {
    environment: c.environment,
    authentication: {
      provider: c.authentication.provider, issuer: c.authentication.issuer, audiences: c.authentication.audiences, algorithms: c.authentication.algorithms,
      clockToleranceSeconds: c.authentication.clockToleranceSeconds, maxTokenBytes: c.authentication.maxTokenBytes, tokenType: c.authentication.tokenType ?? null,
      rolesClaim: c.authentication.rolesClaim, permissionsClaim: c.authentication.permissionsClaim,
      revocation: c.authentication.checks.revocation ? { file: c.authentication.checks.revocation.file ?? null, reloadSeconds: c.authentication.checks.revocation.reloadMs / 1000, redis: c.authentication.checks.revocation.redisUrl ? { key: c.authentication.checks.revocation.redisKey, onFailure: c.authentication.checks.revocation.onFailure } : null } : null,
      introspection: c.authentication.checks.introspection ? (({ uri, clientId, timeoutMs, cacheTtlMs, negativeCacheTtlMs, cacheMaxEntries, onFailure }) => ({ host: uri.host, path: uri.pathname, https: uri.protocol === "https:", clientId, clientSecret: "(set)", timeoutMs, cacheTtlSeconds: cacheTtlMs / 1000, negativeCacheTtlSeconds: negativeCacheTtlMs / 1000, cacheMaxEntries, onFailure }))(c.authentication.checks.introspection) : null,
      key: k.kind === "jwks" ? { kind: "jwks", host: k.uri.host, path: k.uri.pathname, https: k.uri.protocol === "https:", cacheTtlSeconds: k.cacheTtlMs / 1000, timeoutMs: k.timeoutMs, loopbackException: k.loopbackAllowed && k.uri.protocol === "http:" } : { kind: "pem", file: k.file },
    },
    authorization: c.authorization, propagation: c.propagation,
  };
}

function flatten(o: unknown, prefix = "", out: Record<string, unknown> = {}): Record<string, unknown> {
  if (o && typeof o === "object" && !Array.isArray(o)) for (const [k, v] of Object.entries(o as Record<string, unknown>)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  else if (prefix) out[prefix] = o;
  return out;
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
