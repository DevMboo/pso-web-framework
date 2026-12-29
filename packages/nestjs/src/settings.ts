import { readFileSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { NAME_PATTERNS, normalizePrefix } from "@pso/core";
import { loadHttpLimits, loadSecretFiles, StartupError, type HttpLimits, type RatePolicy } from "@pso/http";

/**
 * The configuration of a PSO service, read from the PSO_* variables every backend runtime uses. Every problem is collected and reported
 * together, by variable name; a value (a password, a key) is never part of a message.
 */
export const SSL_MODES = ["disable", "prefer", "require", "verify-ca", "verify-full"] as const;
export type SslMode = (typeof SSL_MODES)[number];
export interface DatabaseSettings { host: string; port: number; name: string; user: string; password: string; sslMode: SslMode; poolSize: number }
export interface TlsMaterialFiles { cert: Buffer; key: Buffer; ca?: Buffer; requestCert: boolean }
export interface ServiceSettings {
  service: string;
  environment: string;
  production: boolean;
  host: string;
  port: number;
  /** "" or "/catalog": the path every endpoint of the service is served under */
  prefix: string;
  tls: TlsMaterialFiles | undefined;
  /** PSO_JWT_* is configured; without it (never in production) every request that needs a caller is refused */
  authentication: boolean;
  database: DatabaseSettings;
  limits: HttpLimits;
  rateLimit: { enabled: boolean; policy: RatePolicy; trusted: BlockList | undefined };
  correlationHeader: string;
  corsOrigins: string[];
}

const list = (v: string | undefined): string[] => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);

function whole(env: NodeJS.ProcessEnv, name: string, def: number, min: number, max: number, problems: string[]): number {
  const raw = env[name]?.trim();
  if (!raw) return def;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (Number.isNaN(n) || n < min || n > max) { problems.push(`${name} must be a whole number between ${min} and ${max}`); return def; }
  return n;
}

function flag(env: NodeJS.ProcessEnv, name: string, def: boolean, problems: string[]): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (!raw) return def;
  if (raw !== "true" && raw !== "false") problems.push(`${name} must be true or false`);
  return raw === "true";
}

function tlsOf(env: NodeJS.ProcessEnv, problems: string[]): TlsMaterialFiles | undefined {
  const cert = env["PSO_TLS_CERT_FILE"]?.trim(), key = env["PSO_TLS_KEY_FILE"]?.trim(), ca = env["PSO_TLS_CLIENT_CA_FILE"]?.trim();
  const mode = env["PSO_TLS_CLIENT_AUTH"]?.trim().toLowerCase() ?? "";
  const required = ["require", "need", "required"].includes(mode);
  if (mode && !required && mode !== "none") problems.push("PSO_TLS_CLIENT_AUTH must be require or none");
  if (!!cert !== !!key) problems.push("PSO_TLS_CERT_FILE and PSO_TLS_KEY_FILE must be set together");
  if (required && !ca) problems.push("PSO_TLS_CLIENT_AUTH=require needs PSO_TLS_CLIENT_CA_FILE (the authority of the accepted client certificates)");
  if (required && !cert) problems.push("PSO_TLS_CLIENT_AUTH=require needs PSO_TLS_CERT_FILE and PSO_TLS_KEY_FILE: client certificates exist only on a TLS connection");
  const read = (name: string, file: string): Buffer | undefined => {
    try { return readFileSync(file); } catch (e) { problems.push(`${name}: ${file} cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"})`); return undefined; }
  };
  if (!cert || !key) return undefined;
  const c = read("PSO_TLS_CERT_FILE", cert), k = read("PSO_TLS_KEY_FILE", key), a = ca ? read("PSO_TLS_CLIENT_CA_FILE", ca) : undefined;
  return c && k ? { cert: c, key: k, ...(a ? { ca: a } : {}), requestCert: required } : undefined;
}

function trustedProxies(env: NodeJS.ProcessEnv, problems: string[]): BlockList | undefined {
  const entries = list(env["PSO_RATE_LIMIT_TRUSTED_PROXIES"]);
  if (!entries.length) return undefined;
  const out = new BlockList();
  for (const e of entries) {
    const [addr = "", bits] = e.split("/");
    const family = isIP(addr), max = family === 6 ? 128 : 32;
    if (family === 0 || (bits !== undefined && (!/^\d+$/.test(bits) || Number(bits) > max))) { problems.push(`PSO_RATE_LIMIT_TRUSTED_PROXIES: "${e.slice(0, 50)}" is not an address or a CIDR`); continue; }
    const type = family === 6 ? "ipv6" : "ipv4";
    if (bits === undefined) out.addAddress(addr, type); else out.addSubnet(addr, Number(bits), type);
  }
  return out;
}

/** Reads and validates the whole configuration. Throws a StartupError listing every problem. Secret files become variables first. */
export function loadServiceSettings(env: NodeJS.ProcessEnv, defaultName?: string): ServiceSettings {
  const problems: string[] = [];
  try { loadSecretFiles(env); } catch (e) { problems.push((e as Error).message); }
  const service = env["PSO_SERVICE_NAME"]?.trim() || defaultName || "";
  if (!NAME_PATTERNS.kebab.test(service)) problems.push("PSO_SERVICE_NAME must be the kebab-case service name");
  const environment = env["PSO_ENV"]?.trim() || "development";
  const production = environment === "production";
  const port = whole(env, "PORT", 8080, 0, 65_535, problems);
  let prefix = "";
  try { prefix = normalizePrefix(env["PSO_SERVICE_PREFIX"] ?? ""); } catch (e) { problems.push(`PSO_SERVICE_PREFIX: ${(e as Error).message}`); }

  const tls = tlsOf(env, problems);
  const authentication = Object.keys(env).some((k) => /^PSO_JWT_(ISSUER|AUDIENCE|JWKS_URI|PUBLIC_KEY_FILE)$/.test(k) && !!env[k]);
  if (!authentication && production) problems.push("PSO_JWT_ISSUER, PSO_JWT_AUDIENCE and PSO_JWT_JWKS_URI must be configured in production");

  const sslMode = (env["PSO_DB_SSLMODE"]?.trim() || "prefer") as SslMode;
  if (!SSL_MODES.includes(sslMode)) problems.push(`PSO_DB_SSLMODE must be one of ${SSL_MODES.join(", ")}`);
  const database: DatabaseSettings = {
    host: env["PSO_DB_HOST"]?.trim() || "localhost", port: whole(env, "PSO_DB_PORT", 5432, 1, 65_535, problems), name: env["PSO_DB_NAME"]?.trim() || service.replace(/-/g, "_"),
    user: env["PSO_DB_USER"]?.trim() ?? "", password: env["PSO_DB_PASSWORD"] || env["DB_PASSWORD"] || "", sslMode, poolSize: whole(env, "PSO_DB_POOL_SIZE", 10, 1, 1000, problems),
  };

  const maxBody = whole(env, "PSO_HTTP_MAX_BODY_BYTES", 1_048_576, 1, 1_073_741_824, problems);
  const limits = loadHttpLimits({ MAX_BODY_BYTES: String(maxBody) });

  const enabled = flag(env, "PSO_RATE_LIMIT_ENABLED", true, problems);
  const policy: RatePolicy = {
    limit: whole(env, "PSO_RATE_LIMIT_LIMIT", 600, 1, 10_000_000, problems), windowSeconds: whole(env, "PSO_RATE_LIMIT_WINDOW_SECONDS", 60, 1, 86_400, problems),
    burst: whole(env, "PSO_RATE_LIMIT_BURST", 100, 1, 10_000_000, problems),
  };
  const trusted = trustedProxies(env, problems);

  const correlationHeader = (env["PSO_CORRELATION_HEADER"]?.trim() || "X-Correlation-ID").toLowerCase();
  if (!/^[a-z0-9-]{1,64}$/.test(correlationHeader)) problems.push("PSO_CORRELATION_HEADER must be a header name");
  const corsOrigins = list(env["PSO_CORS_ALLOWED_ORIGINS"]);
  for (const o of corsOrigins) {
    let origin: string | undefined;
    try { origin = new URL(o).origin; } catch { /* reported below */ }
    if (origin !== o) problems.push(`PSO_CORS_ALLOWED_ORIGINS: "${o.slice(0, 80)}" is not an origin such as https://app.example.com ("*" is refused)`);
  }

  // what this runtime does not have is refused, never ignored
  if (flag(env, "PSO_DISPATCH_ENABLED", false, problems)) problems.push("PSO_DISPATCH_ENABLED=true: PSO Dispatch is not available in the experimental NestJS runtime");

  if (problems.length) throw new StartupError(`invalid service configuration:\n - ${problems.join("\n - ")}\nnothing was started`, problems.map((message) => ({ code: "PSO_CONFIG_INVALID_VALUE", severity: "error" as const, message })));
  return {
    service, environment, production, host: env["HOST"]?.trim() || "0.0.0.0", port, prefix, tls, authentication, database, limits,
    rateLimit: { enabled, policy, trusted }, correlationHeader, corsOrigins,
  };
}
