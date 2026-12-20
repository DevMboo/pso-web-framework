import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import http from "node:http";
import https from "node:https";
import {
  ASYMMETRIC_ALGORITHMS, JwksKeyProvider, JwtVerifier, PemKeyProvider, SecurityConfigError, describeConfig, fetchJwks, isLoopbackHost, loadPublicKeyFile, loadSecurityConfig, readAuthenticationMode,
  type ConfigIssue, type JwksSource, type KeyProvider, type SecurityConfig,
} from "@pso/security";
import { resolveConfig, type ServiceDecl, type WorkspaceConfig } from "@pso/core";
import { DEV_IDENTITY_DIR, KEY_SOURCE_VARIABLES, devIdentityVariables, ensureDevIdentity, mergeProcessEnvironment, mintLocalDevToken } from "@pso/infra";
import { CliError } from "./fsx.ts";
import { str } from "./args.ts";
import { emit, requireWorkspace, type Command, type Ctx } from "./commands.ts";
import { environmentFlag, layersFor, securityCheck } from "./commands-security.ts";
import { effectiveProjectEnv, type EffectiveEnv } from "./project-env.ts";
import { analyzeOrchestrator, orchestratorScopes, routeRows } from "./http-static.ts";
import { readSpringFiles, validateSpring } from "./spring-config.ts";
import { hasInfraContract } from "./commands-infra.ts";
import { devEnvironment, serveDevJwks } from "./dev.ts";

/**
 * security:init, security:inspect and security:doctor.
 *
 *   - init    writes the identity provider of the orchestrator (issuer, audience, key source) into its pso.config(.<env>).json, after
 *             validating the result with the security runtime's own loader. Never overwrites without --force, never writes a secret.
 *   - inspect prints the EFFECTIVE security configuration of every service with the source of every value (read-only, no network).
 *   - doctor  diagnoses a setup: the static checks, then what can only be known by trying: the key source answers, the clock agrees with
 *             the identity provider's, a development token is accepted by the security runtime, certificates are within their dates.
 *
 * None of them prints a secret: a private key, a password or a token is shown as its source and length (or a public fingerprint).
 */

// ------------------------------------------------------------------ shared

const SHORT_KEYS = ["issuer", "audience", "algorithms", "jwks.uri", "publicKey.file"] as const;
type ShortKey = (typeof SHORT_KEYS)[number];
const ALIAS: Record<ShortKey, string> = { issuer: "PSO_JWT_ISSUER", audience: "PSO_JWT_AUDIENCE", algorithms: "PSO_JWT_ALGORITHMS", "jwks.uri": "PSO_JWT_JWKS_URI", "publicKey.file": "PSO_JWT_PUBLIC_KEY_FILE" };
const LEGACY: Record<ShortKey, string> = { issuer: "security.jwt.issuer", audience: "security.jwt.audience", algorithms: "security.jwt.algorithms", "jwks.uri": "security.jwt.jwksUri", "publicKey.file": "security.jwt.publicKeyFile" };
const posix = (p: string): string => p.split(sep).join("/");
const rel = (root: string, p: string): string => posix(relative(root, p)) || ".";
const dirOf = (root: string, s: Pick<ServiceDecl, "path">): string => join(root, ...s.path.split("/"));
const levelZeroOf = (root: string, environment: string): boolean => environment !== "production" && environment !== "staging" && !hasInfraContract(root);
const devSlug = (name: string): string => name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
const devKeyFile = (root: string): string => join(root, ...DEV_IDENTITY_DIR.split("/"), "signing-key.pem");
const DAY = 86_400_000;

/** Where a variable of a service's effective environment comes from (never its value). */
function variableSource(e: EffectiveEnv, name: string): string | undefined {
  if (process.env[name] !== undefined && process.env[name] !== "") return "the process environment";
  for (const s of [...e.sources].reverse()) if (s.keys.includes(name)) return s.file;
  return undefined;
}

/** A URL shown without credentials or query (a query may carry a secret): origin and path, and the length of what was left out. */
function safeUrl(raw: string): string {
  try { const u = new URL(raw); return `${u.protocol}//${u.host}${u.pathname}${u.search ? ` (query of ${u.search.length - 1} characters not shown)` : ""}`; } catch { return `(not a URL, ${raw.length} characters)`; }
}

interface Provenance { value: unknown; source: string }

/** The value and source of each identity setting of the orchestrator, in the precedence order of @pso/security's loader. */
function orchestratorProvenance(root: string, ws: WorkspaceConfig, svc: ServiceDecl, environment: string, e: EffectiveEnv): Record<ShortKey, Provenance> {
  const resolved = resolveConfig(layersFor(root, ws, svc.name, environment, e.env)).values;
  const out = {} as Record<ShortKey, Provenance>;
  for (const k of SHORT_KEYS) {
    const v = ALIAS[k];
    if (e.env[v] !== undefined && e.env[v] !== "") { out[k] = { value: e.env[v], source: `${v} (${variableSource(e, v) ?? "environment"})` }; continue; }
    const full = `security.authentication.${k}`;
    const r = resolved.get(full) ?? resolved.get(LEGACY[k]);
    if (!r) { out[k] = { value: undefined, source: "not set" }; continue; }
    const legacy = !resolved.has(full);
    let source = r.origin === "defaults" ? "framework default" : `${r.source}${legacy ? ` (legacy key ${LEGACY[k]})` : ""}`;
    const ref = typeof r.value === "string" ? /^\$\{env:([A-Za-z0-9_./-]+)\}$/.exec(r.value) : null;
    let value: unknown = r.value;
    if (ref) { const name = ref[1]!; const set = e.env[name] !== undefined && e.env[name] !== ""; source += ` -> \${env:${name}} (${set ? variableSource(e, name) ?? "environment" : "NOT SET"})`; value = set ? e.env[name] : undefined; }
    out[k] = { value, source };
  }
  return out;
}

interface KeyInfo { kind: "jwks" | "pem" | "none"; [k: string]: unknown }

function keyInfo(dir: string, p: Record<ShortKey, Provenance>, cfg: SecurityConfig | undefined): KeyInfo {
  const k = cfg?.authentication.key;
  if (k?.kind === "jwks" || (!k && typeof p["jwks.uri"].value === "string")) {
    const uri = k?.kind === "jwks" ? k.uri.toString() : String(p["jwks.uri"].value);
    return {
      kind: "jwks", uri: safeUrl(uri), source: p["jwks.uri"].source,
      ...(k?.kind === "jwks" ? { https: k.uri.protocol === "https:", loopbackException: k.loopbackAllowed && k.uri.protocol === "http:", trustedHosts: k.trustedHosts, privateHostApproved: k.privateAllowed === true, timeoutMs: k.timeoutMs, cacheTtlSeconds: k.cacheTtlMs / 1000, ...(k.caFile ? { caFile: k.caFile, caFileExists: existsSync(k.caFile) } : {}) } : {}),
    };
  }
  if (k?.kind === "pem" || (!k && typeof p["publicKey.file"].value === "string")) {
    const raw = k?.kind === "pem" ? k.file : String(p["publicKey.file"].value);
    const file = isAbsolute(raw) ? raw : resolve(dir, raw);
    const info: KeyInfo = { kind: "pem", file: raw, source: p["publicKey.file"].source, exists: existsSync(file) };
    if (existsSync(file)) {
      info["bytes"] = statSync(file).size;
      try { const l = loadPublicKeyFile(file, cfg?.authentication.algorithms ?? ["ES256", "RS256"]); info["type"] = l.source; info["fingerprintSha256"] = l.fingerprint; if (l.notAfter) info["notAfter"] = l.notAfter.toISOString(); }
      catch (e) { info["problem"] = `${(e as { code?: string }).code ?? "error"}: ${(e as Error).message}`; }
    }
    return info;
  }
  return { kind: "none" };
}

/** A certificate file described by its dates and subject; a key file only by its presence and size. Never their contents. */
function certificateInfo(file: string): { file: string; exists: boolean; subject?: string; notBefore?: string; notAfter?: string; daysLeft?: number; problem?: string } {
  if (!existsSync(file)) return { file, exists: false };
  try {
    const c = new X509Certificate(readFileSync(file));
    const notAfter = new Date(c.validTo);
    return { file, exists: true, subject: c.subject.replace(/\n/g, ", "), notBefore: new Date(c.validFrom).toISOString(), notAfter: notAfter.toISOString(), daysLeft: Math.floor((notAfter.getTime() - Date.now()) / DAY) };
  } catch (e) { return { file, exists: true, problem: `not a readable PEM certificate (${(e as Error).message.slice(0, 80)})` }; }
}
const fileFacts = (file: string): { file: string; exists: boolean; bytes?: number } => (existsSync(file) ? { file, exists: true, bytes: statSync(file).size } : { file, exists: false });

function inboundTlsInfo(dir: string, e: EffectiveEnv): Record<string, unknown> {
  const pick = (v: string) => { const raw = e.env[v]?.trim(); return raw ? { raw, abs: isAbsolute(raw) ? raw : resolve(dir, raw), source: `${v} (${variableSource(e, v) ?? "environment"})` } : undefined; };
  const cert = pick("PSO_HTTP_TLS_CERT_FILE"), key = pick("PSO_HTTP_TLS_KEY_FILE"), ca = pick("PSO_HTTP_TLS_CLIENT_CA_FILE");
  if (!cert && !key && !ca) return { enabled: false, note: "plain http on the listener (TLS is terminated in front of it, or not used)" };
  return {
    enabled: !!cert && !!key, ...(cert ? { certificate: { ...certificateInfo(cert.abs), source: cert.source } } : {}),
    ...(key ? { privateKey: { ...fileFacts(key.abs), source: key.source, note: "content never shown" } } : {}),
    ...(ca ? { clientCa: { ...certificateInfo(ca.abs), source: ca.source, mutualTls: true } } : {}),
    ...(!cert || !key ? { problem: "PSO_HTTP_TLS_CERT_FILE and PSO_HTTP_TLS_KEY_FILE must be set together: the orchestrator refuses to start" } : {}),
  };
}

function routeSummary(dir: string): { total: number; public: Array<{ method: string; path: string }>; denied: number; guarded: Array<{ guard: string; routes: number; scopes: string[] }> } {
  const rows = routeRows(dir, analyzeOrchestrator(dir));
  const byGuard = new Map<string, { routes: number; scopes: Set<string> }>();
  for (const r of rows.filter((x) => !x.public && x.guards.length)) {
    const g = r.guards.join("+"); const cur = byGuard.get(g) ?? { routes: 0, scopes: new Set<string>() };
    cur.routes++; for (const sc of r.scopes) cur.scopes.add(sc); byGuard.set(g, cur);
  }
  return { total: rows.length, public: rows.filter((r) => r.public).map((r) => ({ method: r.method, path: r.path })), denied: rows.filter((r) => !r.public && !r.guards.length).length, guarded: [...byGuard].map(([guard, v]) => ({ guard, routes: v.routes, scopes: [...v.scopes].sort() })) };
}

// --- Spring: the YAML values with their ${VAR:default} placeholders resolved against the service's own environment
const SPRING_PROFILE: Record<string, string> = { development: "local", test: "test", staging: "staging", production: "prod" };
const at = (o: unknown, path: string): unknown => path.split(".").reduce<unknown>((c, k) => (c && typeof c === "object" && !Array.isArray(c) ? (c as Record<string, unknown>)[k] : undefined), o);

function springValue(files: Array<{ name: string; data: Record<string, unknown> }>, path: string, e: EffectiveEnv, secret = false): Provenance & { set: boolean } {
  let raw: unknown, file = "";
  for (const f of files) { const v = at(f.data, path); if (v !== undefined && v !== null) { raw = v; file = f.name; } }
  if (raw === undefined) return { value: undefined, source: "not set", set: false };
  const m = typeof raw === "string" ? /^\$\{([A-Za-z0-9_.-]+)(?::([^}]*))?\}$/.exec(raw.trim()) : null;
  if (m) {
    const name = m[1]!; const fromEnv = e.env[name];
    if (fromEnv !== undefined && fromEnv !== "") return { value: secret ? undefined : fromEnv, source: `${name} (${variableSource(e, name) ?? "environment"}) via ${file}`, set: true };
    const def = m[2] ?? "";
    return def !== "" ? { value: secret ? undefined : def, source: `default in ${file} (${name} unset)`, set: true } : { value: undefined, source: `not set (${name} unset; placeholder in ${file})`, set: false };
  }
  return { value: secret ? undefined : raw, source: file, set: raw !== "" };
}

function springInspection(root: string, svc: ServiceDecl, environment: string, e: EffectiveEnv) {
  const dir = dirOf(root, svc);
  const { files, errors } = readSpringFiles(dir);
  const profile = SPRING_PROFILE[environment] ?? environment;
  const layered = [...files.filter((f) => f.profile === null), ...files.filter((f) => f.profile === profile)];
  const v = (p: string, secret = false) => springValue(layered, p, e, secret);
  const pom = existsSync(join(dir, "pom.xml")) ? readFileSync(join(dir, "pom.xml"), "utf8") : "";
  const rules = (at(files.find((f) => f.profile === null)?.data, "pso.security.rules") as Array<Record<string, unknown>> | undefined) ?? [];
  const list = (x: unknown): string[] => (Array.isArray(x) ? x.map(String) : typeof x === "string" && x.trim() ? x.split(",").map((s) => s.trim()) : []);
  const origins = v("pso.security.cors.allowed-origins");
  return {
    service: svc.name, kind: "spring-service", runtime: svc.runtime, profile, files: layered.map((f) => f.name),
    starter: /<artifactId>pso-security-spring-boot-starter<\/artifactId>/.test(pom),
    enabled: v("pso.security.enabled").value !== false && v("pso.security.enabled").value !== "false",
    jwt: { issuer: v("pso.security.jwt.issuer"), audience: v("pso.security.jwt.audience"), jwksUri: ((x) => ({ ...x, value: typeof x.value === "string" && x.value ? safeUrl(x.value) : x.value }))(v("pso.security.jwt.jwks-uri")), algorithms: v("pso.security.jwt.algorithms"), clockSkew: v("pso.security.jwt.clock-skew"), privateHosts: v("pso.security.jwt.private-hosts"), caFile: v("pso.security.jwt.ca-file") },
    cors: { enabled: v("pso.security.cors.enabled"), origins: { ...origins, value: list(origins.value) }, allowCredentials: v("pso.security.cors.allow-credentials") },
    rules: { total: rules.length, public: rules.filter((r) => String(r["access"]).toUpperCase() === "PUBLIC").map((r) => String(r["path"])) },
    tls: { enabled: v("server.ssl.enabled"), keyStore: v("server.ssl.key-store"), keyStorePassword: v("server.ssl.key-store-password", true), certificate: v("server.ssl.certificate"), certificatePrivateKey: v("server.ssl.certificate-private-key") },
    parseErrors: errors,
  };
}

/** A service of another runtime (Node service, Python, .NET, PHP): its PSO SDK reads the PSO_JWT_* variables. */
function variablesInspection(root: string, svc: ServiceDecl, e: EffectiveEnv) {
  const vars = ["PSO_JWT_ISSUER", "PSO_JWT_AUDIENCE", "PSO_JWT_JWKS_URI", "PSO_JWT_PUBLIC_KEY_FILE", "PSO_JWT_ALGORITHMS"].map((n) => {
    const set = e.env[n] !== undefined && e.env[n] !== "";
    return { name: n, value: set ? (n === "PSO_JWT_JWKS_URI" ? safeUrl(e.env[n]!) : e.env[n]) : undefined, source: set ? variableSource(e, n) ?? "environment" : "not set" };
  });
  return { service: svc.name, kind: "service", runtime: svc.runtime, configuration: "environment variables (PSO_JWT_*), read by the service's PSO SDK at start-up", variables: vars, note: `the source files of ${svc.path} are not interpreted by this command` };
}

function orchestratorInspection(root: string, ws: WorkspaceConfig, svc: ServiceDecl, environment: string, e: EffectiveEnv) {
  const dir = dirOf(root, svc);
  const mode = readAuthenticationMode(dir, e.env, environment);
  let cfg: SecurityConfig | undefined; let issues: ConfigIssue[] = [];
  try { cfg = loadSecurityConfig({ projectDir: dir, environment, env: e.env }); } catch (x) { issues = x instanceof SecurityConfigError ? x.issues : [{ code: "PSO_SEC_ERROR", message: (x as Error).message }]; }
  const prov = orchestratorProvenance(root, ws, svc, environment, e);
  const ownKeySource = KEY_SOURCE_VARIABLES.filter((k) => e.env[k] !== undefined && e.env[k] !== "");
  const levelZero = levelZeroOf(root, environment);
  const auth = cfg ? (describeConfig(cfg)["authentication"] as Record<string, unknown>) : undefined;
  return {
    service: svc.name, kind: "orchestrator", runtime: svc.runtime, provider: mode.provider, ...(mode.customProvider ? { customProvider: mode.customProvider } : {}),
    status: cfg ? "valid" : "invalid", issues,
    ...(auth ? { authentication: { issuer: auth["issuer"], audiences: auth["audiences"], algorithms: auth["algorithms"], clockToleranceSeconds: auth["clockToleranceSeconds"], maxTokenBytes: auth["maxTokenBytes"], tokenType: auth["tokenType"], rolesClaim: auth["rolesClaim"], permissionsClaim: auth["permissionsClaim"] } } : {}),
    sources: Object.fromEntries(SHORT_KEYS.map((k) => [k, { value: k === "jwks.uri" && typeof prov[k].value === "string" ? safeUrl(prov[k].value as string) : prov[k].value, source: prov[k].source }])),
    key: keyInfo(dir, prov, cfg),
    routes: routeSummary(dir),
    tls: inboundTlsInfo(dir, e),
    cors: "not handled by the orchestrator (by design: every shell reaches it on the same origin); Spring services have their own pso.security.cors",
    ...(levelZero ? { pso_dev: ownKeySource.length ? `not applied: the orchestrator selects its own key source (${ownKeySource.map((k) => `${k} from ${variableSource(e, k) ?? "environment"}`).join(", ")})` : `under \`pso dev\` the development identity fills every PSO_JWT_* variable that is not set: issuer urn:pso:dev:${devSlug(ws.name)}, audience ${devSlug(ws.name)}, ES256, key set served on a loopback port chosen at start (tokens: pso dev:token)` } : {}),
    propagation: cfg?.propagation.forward ?? null,
  };
}

function selectServices(ctx: Ctx, ws: WorkspaceConfig): ServiceDecl[] {
  const only = str(ctx.flags["service"]);
  if (only !== undefined && !ws.services.some((s) => s.name === only)) throw new CliError(`Unknown service "${only}"`, `Known: ${ws.services.map((s) => s.name).join(", ")}`, 2);
  return ws.services.filter((s) => !only || s.name === only);
}
const isOrchestrator = (s: ServiceDecl): boolean => s.role === "orchestrator" && s.runtime === "node";

// ------------------------------------------------------------------ inspect

function renderProv(label: string, p: { value: unknown; source: string }): string {
  const v = p.value === undefined ? "-" : typeof p.value === "string" ? p.value : JSON.stringify(p.value);
  return `    ${label.padEnd(22)} ${v.padEnd(44)} ${p.source}`;
}

function renderInspection(r: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (r["kind"] === "orchestrator") {
    out.push(`${r["service"]} (orchestrator) provider ${r["provider"]}${r["customProvider"] ? ` (${r["customProvider"]})` : ""}: configuration ${r["status"]}${r["status"] === "invalid" && r["pso_dev"] && !String(r["pso_dev"]).startsWith("not applied") ? " when started outside `pso dev` (see \"pso dev\" below)" : ""}`);
    for (const i of r["issues"] as ConfigIssue[]) out.push(`    ${i.code}: ${i.message}`);
    out.push("  identity:");
    for (const [k, p] of Object.entries(r["sources"] as Record<string, { value: unknown; source: string }>)) out.push(renderProv(k, p));
    const a = r["authentication"] as Record<string, unknown> | undefined;
    if (a) out.push(`    effective: audiences ${JSON.stringify(a["audiences"])}, algorithms ${JSON.stringify(a["algorithms"])}, clock tolerance ${a["clockToleranceSeconds"]}s, max token ${a["maxTokenBytes"]} bytes${a["tokenType"] ? `, typ ${a["tokenType"]}` : ""}, roles claim ${a["rolesClaim"]}, permissions claim ${a["permissionsClaim"]}`);
    const k = r["key"] as KeyInfo;
    out.push(`  key source: ${k.kind === "none" ? "none" : Object.entries(k).filter(([n]) => n !== "kind").map(([n, v]) => `${n} ${typeof v === "string" ? v : JSON.stringify(v)}`).join("; ")}`);
    const rt = r["routes"] as ReturnType<typeof routeSummary>;
    out.push(`  routes: ${rt.total} (${rt.public.length} public, ${rt.denied} denied by default)`);
    for (const g of rt.guarded) out.push(`    guard ${g.guard}: ${g.routes} route(s), scopes ${g.scopes.length ? g.scopes.join(", ") : "-"}`);
    for (const p of rt.public) out.push(`    public ${p.method} ${p.path}`);
    const t = r["tls"] as Record<string, unknown>;
    out.push(`  inbound TLS: ${t["enabled"] ? "on" : "off"}${t["note"] ? ` (${t["note"]})` : ""}`);
    for (const n of ["certificate", "privateKey", "clientCa"]) if (t[n]) out.push(`    ${n}: ${Object.entries(t[n] as Record<string, unknown>).map(([x, y]) => `${x} ${String(y)}`).join("; ")}`);
    if (t["problem"]) out.push(`    PROBLEM: ${t["problem"]}`);
    out.push(`  CORS: ${r["cors"]}`);
    if (r["pso_dev"]) out.push(`  level 0: ${r["pso_dev"]}`);
  } else if (r["kind"] === "spring-service") {
    out.push(`${r["service"]} (spring-boot, profile ${r["profile"]}: ${(r["files"] as string[]).join(" + ") || "no application*.yml"}) security ${r["enabled"] ? "enabled" : "DISABLED"}${r["starter"] ? "" : " (no PSO security starter)"}`);
    out.push("  jwt:");
    for (const [k, p] of Object.entries(r["jwt"] as Record<string, Provenance>)) out.push(renderProv(k, p));
    const c = r["cors"] as Record<string, Provenance>;
    out.push(`  CORS: ${c["enabled"]!.value === true || c["enabled"]!.value === "true" ? "on" : "off"} (${c["enabled"]!.source}); origins ${JSON.stringify(c["origins"]!.value)}; credentials ${String(c["allowCredentials"]!.value ?? false)}`);
    const ru = r["rules"] as { total: number; public: string[] };
    out.push(`  rules: ${ru.total} (public: ${ru.public.join(", ") || "none"}); everything else needs a valid token`);
    const t = r["tls"] as Record<string, Provenance & { set: boolean }>;
    out.push(`  TLS: server.ssl.enabled ${String(t["enabled"]!.value ?? false)}; key store ${t["keyStore"]!.set ? `${String(t["keyStore"]!.value)} (${t["keyStore"]!.source})` : "-"}; key store password ${t["keyStorePassword"]!.set ? `set (${t["keyStorePassword"]!.source}), value not shown` : "-"}${t["certificate"]!.set ? `; certificate ${String(t["certificate"]!.value)}` : ""}`);
    for (const pe of r["parseErrors"] as Array<{ file: string; message: string }>) out.push(`  PARSE ERROR ${pe.file}: ${pe.message}`);
  } else {
    out.push(`${r["service"]} (${r["runtime"]}): ${r["configuration"]}`);
    for (const v of r["variables"] as Array<{ name: string; value?: unknown; source: string }>) out.push(`    ${v.name.padEnd(24)} ${String(v.value ?? "-").padEnd(44)} ${v.source}`);
  }
  return out;
}

// ------------------------------------------------------------------ doctor

export type CheckStatus = "ok" | "warn" | "fail" | "skip";
export interface DoctorCheck { target: string; check: string; status: CheckStatus; detail: string; remediation?: string }

/**
 * One HTTPS (or loopback http) GET to an endpoint that answered already: the provider's clock and, for https, the server certificate's dates.
 * A response served from a cache carries the origin's Date and its Age in seconds: the provider's "now" is Date + Age.
 */
function probe(uri: URL, o: { timeoutMs: number; caFile?: string }): Promise<{ date?: Date; cert?: { subject: string; notBefore: Date; notAfter: Date } ; error?: string }> {
  return new Promise((done) => {
    const mod = uri.protocol === "https:" ? https : http;
    let ca: Buffer | undefined; if (o.caFile) try { ca = readFileSync(o.caFile); } catch { /* reported by the configuration check */ }
    const req = mod.request(uri, { method: "GET", agent: false, headers: { accept: "application/json", "user-agent": "pso-security-doctor" }, ...(ca ? { ca } : {}) } as https.RequestOptions, (res) => {
      const age = Number(res.headers["age"] ?? 0);
      const date = res.headers["date"] ? new Date(new Date(String(res.headers["date"])).getTime() + (Number.isFinite(age) && age > 0 ? age * 1000 : 0)) : undefined;
      let cert: { subject: string; notBefore: Date; notAfter: Date } | undefined;
      const sock = res.socket as import("node:tls").TLSSocket;
      if (typeof sock.getPeerCertificate === "function") { const c = sock.getPeerCertificate(); if (c && c.valid_to) cert = { subject: String(c.subject?.CN ?? ""), notBefore: new Date(c.valid_from), notAfter: new Date(c.valid_to) }; }
      res.resume(); res.on("end", () => done({ ...(date && !Number.isNaN(date.getTime()) ? { date } : {}), ...(cert ? { cert } : {}) }));
    });
    req.setTimeout(o.timeoutMs, () => { req.destroy(new Error(`no answer within ${o.timeoutMs} ms`)); });
    req.on("error", (e) => done({ error: e.message }));
    req.end();
  });
}

function certCheck(target: string, what: string, notBefore: Date, notAfter: Date, remediation: string): DoctorCheck {
  const now = Date.now(); const days = Math.floor((notAfter.getTime() - now) / DAY);
  if (now < notBefore.getTime()) return { target, check: `certificate: ${what}`, status: "fail", detail: `not valid before ${notBefore.toISOString()}`, remediation: `Check this machine's clock; otherwise ${remediation}` };
  if (days < 0) return { target, check: `certificate: ${what}`, status: "fail", detail: `expired ${notAfter.toISOString()}`, remediation };
  if (days < 30) return { target, check: `certificate: ${what}`, status: "warn", detail: `expires ${notAfter.toISOString()} (in ${days} day(s))`, remediation };
  return { target, check: `certificate: ${what}`, status: "ok", detail: `valid until ${notAfter.toISOString()} (${days} days)` };
}

const KEY_FAMILY: Record<string, RegExp> = { EC: /^ES/, RSA: /^(RS|PS)/, OKP: /^EdDSA$/ };
const JWKS_FIX: Record<string, string> = {
  jwks_dns: "Check the host name of the JWKS URI and this machine's DNS",
  jwks_network: "Check that the identity provider is running and reachable from where the orchestrator runs (firewall, proxy)",
  jwks_connect_timeout: "Check that the identity provider is reachable from where the orchestrator runs (firewall, proxy)",
  jwks_timeout: "The identity provider is slow: check it, or raise security.authentication.jwks.timeoutMs",
  jwks_tls: "Trust the provider's certificate authority with security.authentication.jwks.caFile (PSO_JWT_JWKS_CA_FILE), or fix its certificate",
  jwks_status: "Check the path of the JWKS URI (the provider's discovery document names it: jwks_uri)",
  jwks_content_type: "The URI does not serve a key set: use the provider's jwks_uri",
  jwks_invalid: "The URI does not serve a usable key set: use the provider's jwks_uri",
  jwks_redirect: "Use the final URL: redirects are never followed",
  jwks_blocked_address: "A private identity provider must be approved: security.authentication.jwks.privateHosts (host:port)",
  jwks_private_material: "The endpoint publishes private key material: fix the identity provider immediately",
};

async function doctorOrchestrator(root: string, ws: WorkspaceConfig, svc: ServiceDecl, environment: string, offline: boolean, add: (c: Omit<DoctorCheck, "target">) => void): Promise<void> {
  const dir = dirOf(root, svc);
  const levelZero = levelZeroOf(root, environment);
  const eff = effectiveProjectEnv(root, svc, process.env, environment);
  const ownKeySource = KEY_SOURCE_VARIABLES.filter((k) => eff.env[k] !== undefined && eff.env[k] !== "");
  const mode = readAuthenticationMode(dir, eff.env, environment);
  const cleanup: Array<() => void> = [];
  try {
    // 1. the environment the orchestrator would really get: in development without pso.infra.json, what `pso dev` gives it (the development
    //    identity, served here on loopback exactly as pso dev serves it), otherwise its own sources
    let runEnv: NodeJS.ProcessEnv = eff.env;
    let simulated = false;
    const identityExists = existsSync(devKeyFile(root));
    if (levelZero && mode.provider === "jwt") {
      if (!identityExists) add({ check: "development identity", status: "warn", detail: `${DEV_IDENTITY_DIR}/ has no signing key yet: the first \`pso dev\` or \`pso dev:token\` creates it`, remediation: "Run `pso dev` once (or `pso dev:token`); this command does not create keys" });
      else {
        const id = ensureDevIdentity(root, ws.name); // the key exists: this only reads it
        const served = await serveDevJwks(id.jwks); cleanup.push(() => served.server.close());
        const env = { ...devEnvironment(root, svc, process.env, false).env };
        const merged = mergeProcessEnvironment(env, devIdentityVariables(id, served.uri));
        runEnv = env; simulated = merged.added.length > 0;
        add({ check: "development identity", status: ownKeySource.length ? "warn" : "ok", detail: ownKeySource.length ? `not applied by pso dev: the orchestrator selects its own key source (${ownKeySource.map((k) => `${k} from ${variableSource(eff, k) ?? "environment"}`).join(", ")})` : `applied by pso dev (${merged.added.join(", ") || "nothing missing"}); issuer ${id.issuer}, audience ${id.audience}`, ...(ownKeySource.length ? { remediation: "Remove the variable to use the development identity and `pso dev:token`, or sign tokens with the provider you selected" } : {}) });
      }
    }

    // 2. static configuration, with the security runtime's own loader
    let cfg: SecurityConfig | undefined;
    if (mode.issues.length) add({ check: "configuration", status: "fail", detail: mode.issues.map((i) => `${i.code}: ${i.message}`).join("; "), remediation: "Fix security.authentication.provider" });
    if (mode.provider === "custom") { add({ check: "configuration", status: "skip", detail: `custom authentication (${mode.customProvider ?? "unnamed"}): token verification is the project's own code and is not exercised here`, remediation: "Test the custom guard with real tokens" }); return; }
    try {
      cfg = loadSecurityConfig({ projectDir: dir, environment, env: runEnv });
      const k = cfg.authentication.key;
      add({ check: "configuration", status: "ok", detail: `valid for "${environment}"${simulated ? " (as pso dev starts it)" : ""}: issuer ${cfg.authentication.issuer}, audience ${cfg.authentication.audiences.join(",")}, algorithms ${cfg.authentication.algorithms.join(",")}, key ${k.kind === "jwks" ? safeUrl(k.uri.toString()) : rel(root, k.file)}` });
    } catch (x) {
      const issues = x instanceof SecurityConfigError ? x.issues : [{ code: "PSO_SEC_ERROR", message: (x as Error).message }];
      const onlyMissing = issues.every((i) => i.code === "PSO_SEC_MISSING");
      const waitIdentity = levelZero && !identityExists && onlyMissing;
      add({ check: "configuration", status: waitIdentity ? "warn" : "fail", detail: issues.map((i) => `${i.code}: ${i.message}`).join("; "), remediation: waitIdentity ? "`pso dev` provides these settings with the development identity" : `pso security:init${environment === "development" ? "" : ` --env ${environment}`} --issuer <url> --audience <name> --jwks-uri <url> (or set the PSO_JWT_* variables where the orchestrator runs)` });
    }

    // 3. the key source answers, the clock agrees, certificates are within their dates
    if (cfg) {
      const k = cfg.authentication.key;
      if (k.kind === "pem") {
        try {
          const l = loadPublicKeyFile(k.file, cfg.authentication.algorithms);
          add({ check: "key source", status: "ok", detail: `${rel(root, k.file)}: ${l.source === "x509" ? "certificate" : "public key"}, SHA-256 ${l.fingerprint.slice(0, 16)}…, compatible with ${cfg.authentication.algorithms.join(",")}` });
          if (l.notAfter && l.notBefore) add(certCheck(svc.name, `pinned verification certificate ${rel(root, k.file)}`, l.notBefore, l.notAfter, "Publish a new certificate from the identity provider and replace the file (it is reloaded without a restart)"));
        } catch (e) { add({ check: "key source", status: "fail", detail: `${rel(root, k.file)}: ${(e as { code?: string }).code ?? "error"}: ${(e as Error).message}`, remediation: "Point security.authentication.publicKey.file at the provider's PUBLIC key or certificate (PEM)" }); }
        add({ check: "clock", status: "skip", detail: "a local key file has no remote clock to compare with", remediation: "Keep this machine's clock synchronized (NTP): tokens are checked with a tolerance of " + `${cfg.authentication.clockToleranceSeconds}s` });
      } else if (offline) {
        add({ check: "key source", status: "skip", detail: `--offline: ${safeUrl(k.uri.toString())} was not contacted` });
      } else {
        const local = isLoopbackHost(k.uri.hostname);
        try {
          const set = await fetchJwks(k);
          const usable = set.keys.filter((j) => cfg!.authentication.algorithms.some((a) => KEY_FAMILY[String(j.kty)]?.test(a) && (!j.alg || j.alg === a)));
          add({ check: "key source", status: usable.length ? "ok" : "fail", detail: `${safeUrl(k.uri.toString())}${simulated && local ? " (served by this command exactly as pso dev serves it)" : ""} answered with ${set.keys.length} key(s) (kid ${set.keys.map((j) => j.kid ?? "-").join(", ")}); ${usable.length} usable with ${cfg.authentication.algorithms.join(",")}`, ...(usable.length ? {} : { remediation: "Allow the algorithm the provider signs with in security.authentication.algorithms (PSO_JWT_ALGORITHMS)" }) });
          if (simulated && local) add({ check: "clock", status: "skip", detail: "the key set is served by this machine (development identity): there is no other clock" });
          else {
            const p = await probe(k.uri, { timeoutMs: k.timeoutMs, ...(k.caFile ? { caFile: k.caFile } : {}) });
            if (p.error) add({ check: "clock", status: "skip", detail: `second request failed: ${p.error}` });
            else if (!p.date) add({ check: "clock", status: "skip", detail: "the identity provider sent no Date header to compare with" });
            else {
              const skew = Math.round((Date.now() - p.date.getTime()) / 1000);
              const tol = cfg.authentication.clockToleranceSeconds;
              add({ check: "clock", status: Math.abs(skew) <= tol + 1 ? "ok" : "warn", detail: `this machine is ${Math.abs(skew)}s ${skew >= 0 ? "ahead of" : "behind"} ${k.uri.host} (Date + Age headers, 1 s resolution); tolerance ${tol}s`, ...(Math.abs(skew) <= tol + 1 ? {} : { remediation: "Synchronize the clocks (NTP): fresh tokens look not-yet-valid or expired beyond the tolerance (security.authentication.clockToleranceSeconds)" }) });
            }
            if (p.cert) add(certCheck(svc.name, `JWKS endpoint ${k.uri.host} (${p.cert.subject})`, p.cert.notBefore, p.cert.notAfter, "Renew the identity provider's TLS certificate"));
          }
        } catch (e) {
          const code = (e as { code?: string }).code ?? "error";
          add({ check: "key source", status: "fail", detail: `${safeUrl(k.uri.toString())}: ${code}: ${(e as Error).message}${local && levelZero ? " (a loopback key set is only served while `pso dev` runs)" : ""}`, remediation: JWKS_FIX[code] ?? "Check the JWKS URI" });
          add({ check: "clock", status: "skip", detail: "the key source did not answer" });
        }
        if (k.caFile) { const c = certificateInfo(k.caFile); if (c.notAfter && c.notBefore) add(certCheck(svc.name, `JWKS certificate authority ${rel(root, k.caFile)}`, new Date(c.notBefore), new Date(c.notAfter), "Replace security.authentication.jwks.caFile with the provider's current authority")); }
      }
    }

    // 4. inbound TLS of the listener
    const t = inboundTlsInfo(dir, { ...eff, env: runEnv });
    if (t["problem"]) add({ check: "inbound TLS", status: "fail", detail: String(t["problem"]), remediation: "Set both, or neither" });
    const cert = t["certificate"] as ReturnType<typeof certificateInfo> | undefined;
    if (cert) {
      if (!cert.exists) add({ check: "inbound TLS", status: "fail", detail: `certificate ${cert.file} does not exist`, remediation: "pso tls:init --dev (development) or install the certificate" });
      else if (cert.problem) add({ check: "inbound TLS", status: "fail", detail: `${cert.file}: ${cert.problem}`, remediation: "Use a PEM certificate" });
      else add(certCheck(svc.name, `inbound TLS ${rel(root, cert.file)}`, new Date(cert.notBefore!), new Date(cert.notAfter!), "Renew it (development: pso tls:init --dev --force)"));
      const key = t["privateKey"] as { exists: boolean; file: string } | undefined;
      if (key && !key.exists) add({ check: "inbound TLS", status: "fail", detail: `private key ${key.file} does not exist`, remediation: "Install the key next to the certificate" });
    } else if (!t["problem"]) add({ check: "inbound TLS", status: "skip", detail: "not configured on the listener (PSO_HTTP_TLS_CERT_FILE)" });

    // 5. a token from `pso dev:token` is accepted by the security runtime with this configuration
    if (hasInfraContract(root)) add({ check: "dev token", status: "skip", detail: "this workspace declares pso.infra.json: tokens come from `pso infra:token` (its identity provider), not from pso dev:token" });
    else if (!levelZero) add({ check: "dev token", status: "skip", detail: `development tokens are never valid in "${environment}"` });
    else if (!identityExists) add({ check: "dev token", status: "warn", detail: "not verified: there is no development identity yet", remediation: "Run `pso dev` (or `pso dev:token`) once, then this command again" });
    else if (!cfg) add({ check: "dev token", status: "fail", detail: "not verified: the configuration is invalid (see above)", remediation: "Fix the configuration first" });
    else {
      const t2 = mintLocalDevToken(root, ws.name, { sub: "pso-doctor", scopes: orchestratorScopes(root, ws), ttlSec: 60 }); // in memory only: never printed or stored
      const kp: KeyProvider = cfg.authentication.key.kind === "jwks" ? new JwksKeyProvider(cfg.authentication.key as JwksSource) : new PemKeyProvider(cfg.authentication.key, cfg.authentication.algorithms);
      cleanup.push(() => kp.close());
      try {
        await kp.init();
        const r = await new JwtVerifier(cfg.authentication, kp).verifyToken(t2.token);
        add(r.ok ? { check: "dev token", status: "ok", detail: `a token from pso dev:token is accepted: signature, issuer, audience and expiry verified by the security runtime (scopes ${[...new Set(r.principal.scopes)].join(", ") || "none"})` }
          : { check: "dev token", status: "fail", detail: `a token from pso dev:token would be rejected: ${r.reason}`, remediation: ownKeySource.length ? `The orchestrator's own key source (${ownKeySource.join(", ")}) replaces the development identity: remove it to use pso dev:token` : "Remove PSO_JWT_ISSUER / PSO_JWT_AUDIENCE from the orchestrator's .env files so pso dev can apply the development identity" });
      } catch (e) { add({ check: "dev token", status: "fail", detail: `not verified: the keys could not be loaded (${(e as Error).message})`, remediation: "Fix the key source (see above)" }); }
    }
  } finally { for (const c of cleanup.reverse()) { try { c(); } catch { /* best effort */ } } }
}

async function doctorSpring(root: string, ws: WorkspaceConfig, svc: ServiceDecl, environment: string, offline: boolean, add: (c: Omit<DoctorCheck, "target">) => void): Promise<void> {
  const findings = validateSpring(root, svc);
  const bad = findings.filter((f) => f.severity === "critical" || f.severity === "high");
  add(bad.length ? { check: "configuration", status: "fail", detail: bad.map((f) => `${f.id}: ${f.message}`).join("; "), remediation: bad[0]!.remediation } : findings.length ? { check: "configuration", status: "warn", detail: findings.map((f) => `${f.id}: ${f.message}`).join("; "), remediation: findings[0]!.remediation } : { check: "configuration", status: "ok", detail: "pso.security.* is valid (static)" });
  const levelZero = levelZeroOf(root, environment);
  const eff = effectiveProjectEnv(root, svc, process.env, environment);
  let env = eff;
  if (levelZero && existsSync(devKeyFile(root))) {
    const id = ensureDevIdentity(root, ws.name);
    const merged = { ...devEnvironment(root, svc, process.env, false).env };
    mergeProcessEnvironment(merged, devIdentityVariables(id, "http://127.0.0.1:0/.well-known/jwks.json"));
    env = { ...eff, env: merged };
    const s = springInspection(root, svc, environment, env);
    const ok = s.jwt.issuer.value === id.issuer && s.jwt.audience.value === id.audience;
    add({ check: "development identity", status: ok ? "ok" : "warn", detail: ok ? `under pso dev the issuer and audience resolve to the development identity (${id.issuer}); configuration only: the service verifies tokens itself at run time` : `under pso dev the issuer resolves to ${String(s.jwt.issuer.value ?? "-")} (${s.jwt.issuer.source}) and the audience to ${String(s.jwt.audience.value ?? "-")}: tokens from pso dev:token will be rejected`, ...(ok ? {} : { remediation: "Keep pso.security.jwt.* on the ${PSO_JWT_*:} placeholders and do not set those variables in the service's .env" }) });
    return; // the key set of pso dev only exists while it runs
  }
  if (levelZero && !eff.env["PSO_JWT_JWKS_URI"]) { add({ check: "key source", status: "skip", detail: "level 0: `pso dev` gives the service the development identity when it starts it; there is none yet", remediation: "Run `pso dev` (or `pso dev:token`) once, then this command again" }); return; }
  const s = springInspection(root, svc, environment, env);
  const uriRaw = s.jwt.jwksUri.set ? springValue([...readSpringFiles(dirOf(root, svc)).files.filter((f) => f.profile === null || f.profile === s.profile)], "pso.security.jwt.jwks-uri", env).value : undefined;
  if (typeof uriRaw !== "string" || !uriRaw) { add({ check: "key source", status: environment === "production" ? "fail" : "warn", detail: `pso.security.jwt.jwks-uri is not set for "${environment}" (${s.jwt.jwksUri.source})`, remediation: "Set PSO_JWT_JWKS_URI where the service runs" }); return; }
  if (offline) { add({ check: "key source", status: "skip", detail: `--offline: ${safeUrl(uriRaw)} was not contacted` }); return; }
  let uri: URL; try { uri = new URL(uriRaw); } catch { add({ check: "key source", status: "fail", detail: "pso.security.jwt.jwks-uri is not a URL", remediation: "Fix PSO_JWT_JWKS_URI" }); return; }
  const loopbackAllowed = isLoopbackHost(uri.hostname) && environment !== "production";
  const approved = String(s.jwt.privateHosts.value ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  const caFile = typeof s.jwt.caFile.value === "string" && s.jwt.caFile.value ? s.jwt.caFile.value : undefined;
  const src: JwksSource = { kind: "jwks", uri, timeoutMs: 3000, cacheTtlMs: 600_000, cooldownMs: 30_000, maxStaleMs: 3_600_000, maxBytes: 262_144, trustedHosts: [], loopbackAllowed, privateAllowed: approved.includes(`${uri.hostname.toLowerCase()}:${uri.port || "443"}`), ...(caFile ? { caFile } : {}) };
  try { const set = await fetchJwks(src); add({ check: "key source", status: "ok", detail: `${safeUrl(uriRaw)} answered with ${set.keys.length} key(s)` }); }
  catch (e) { const code = (e as { code?: string }).code ?? "error"; add({ check: "key source", status: "fail", detail: `${safeUrl(uriRaw)}: ${code}: ${(e as Error).message}`, remediation: JWKS_FIX[code] ?? "Check PSO_JWT_JWKS_URI" }); }
}

// ------------------------------------------------------------------ init

const DEV_ISSUER = /^urn:pso:dev:/;
const textValue = (flag: string, v: string): string => {
  if (!v.trim() || v.length > 2048 || /[\u0000-\u001f]/.test(v)) throw new CliError(`--${flag} must be a non-empty single line (at most 2048 characters)`, undefined, 2);
  if (/-----BEGIN /.test(v)) throw new CliError(`--${flag} contains PEM material: key material never goes into pso.config.json`, "Pass the path of a PUBLIC key file with --public-key-file", 2);
  return v.trim();
};
const ENV_REF = /^\$\{env:[A-Za-z0-9_./-]+\}$/;
const get = (o: Record<string, unknown>, path: string[]): unknown => path.reduce<unknown>((c, k) => (c && typeof c === "object" && !Array.isArray(c) ? (c as Record<string, unknown>)[k] : undefined), o);
const obj = (o: Record<string, unknown>, k: string): Record<string, unknown> => { if (typeof o[k] !== "object" || o[k] === null || Array.isArray(o[k])) o[k] = {}; return o[k] as Record<string, unknown>; };

function initCommand(ctx: Ctx): number {
  const { root, config } = requireWorkspace(ctx);
  const orchestrators = config.services.filter(isOrchestrator);
  const named = str(ctx.flags["service"]);
  const svc = named !== undefined ? orchestrators.find((s) => s.name === named) : orchestrators.length === 1 ? orchestrators[0] : undefined;
  if (named !== undefined && !svc) throw new CliError(`"${named}" is not an orchestrator of this workspace`, `Orchestrators: ${orchestrators.map((s) => s.name).join(", ") || "none"}. Spring and other services read PSO_JWT_* from their environment: nothing to write for them`, 2);
  if (!svc) throw new CliError(orchestrators.length ? "This workspace has several orchestrators" : "This workspace has no orchestrator", orchestrators.length ? `Choose one with --service (${orchestrators.map((s) => s.name).join(", ")})` : "pso create orchestrator <name>", 2);
  const envRaw = str(ctx.flags["env"]);
  const environment = envRaw !== undefined ? environmentFlag(ctx) : undefined;
  const dir = dirOf(root, svc);
  const fileName = environment ? `pso.config.${environment}.json` : "pso.config.json";
  const file = join(dir, fileName);
  const infra = hasInfraContract(root);

  const issuer = str(ctx.flags["issuer"]), audience = str(ctx.flags["audience"]), jwksUri = str(ctx.flags["jwks-uri"]), pemFile = str(ctx.flags["public-key-file"]);
  if (issuer === undefined && audience === undefined && jwksUri === undefined && pemFile === undefined) {
    const example = `pso security:init --env production --issuer https://idp.example.com/realms/main --audience ${devSlug(config.name)} --jwks-uri https://idp.example.com/realms/main/protocol/openid-connect/certs`;
    throw new CliError("Nothing to write: give the identity provider (--issuer, --audience and --jwks-uri or --public-key-file)", infra
      ? `This workspace declares its infrastructure (pso.infra.json): \`pso dev\` gives the services the identity provider declared there (pso infra:identity; tokens: pso infra:token). Declare the provider of another environment with, for example: ${example}`
      : `In development \`pso dev\` gives the orchestrator its development identity (level 0; tokens: pso dev:token), so nothing has to be written. Declare the real provider for production with, for example: ${example}`, 2);
  }
  const missing = [issuer === undefined && "--issuer", audience === undefined && "--audience", jwksUri === undefined && pemFile === undefined && "--jwks-uri or --public-key-file"].filter(Boolean);
  if (missing.length) throw new CliError(`Missing ${missing.join(", ")}`, "issuer, audience and exactly one key source are written together (the orchestrator refuses a partial identity)", 2);
  if (jwksUri !== undefined && pemFile !== undefined) throw new CliError("Give exactly one key source: --jwks-uri or --public-key-file", undefined, 2);

  const settings: Record<string, unknown> = {};
  settings["issuer"] = textValue("issuer", issuer!);
  if (DEV_ISSUER.test(String(settings["issuer"]))) throw new CliError("The development identity (urn:pso:dev:...) is never written to configuration", "`pso dev` applies it on its own in development; it must never reach staging or production", 1);
  const auds = textValue("audience", audience!).split(",").map((x) => x.trim()).filter(Boolean);
  settings["audience"] = auds.length === 1 ? auds[0] : auds;
  if (jwksUri !== undefined) {
    const u = textValue("jwks-uri", jwksUri);
    if (!ENV_REF.test(u)) {
      let url: URL; try { url = new URL(u); } catch { throw new CliError("--jwks-uri is not a URL", "https://<identity provider>/.../jwks (or a reference: ${env:NAME})", 2); }
      if (url.username || url.password) throw new CliError("--jwks-uri contains credentials: they never go into pso.config.json", "A JWKS endpoint is public; use a URL without user:password", 2);
    }
    settings["jwks.uri"] = u;
  } else {
    const p = textValue("public-key-file", pemFile!);
    if (ENV_REF.test(p)) settings["publicKey.file"] = p;
    else {
      const abs = resolve(ctx.cwd, p);
      if (!existsSync(abs) || !statSync(abs).isFile()) throw new CliError(`--public-key-file: ${p} does not exist`, "Pass the identity provider's public key or certificate (PEM)", 2);
      if (statSync(abs).size <= 65_536 && /PRIVATE KEY/.test(readFileSync(abs, "utf8"))) throw new CliError(`${p} contains a PRIVATE key`, "Verification needs only the PUBLIC key or certificate: export it (openssl pkey -pubout) and keep the private key out of the project", 1);
      // inside the workspace the path is written relative to the orchestrator (the loader resolves it from there): the file moves with the project
      const inWorkspace = !relative(root, abs).startsWith("..") && !isAbsolute(relative(root, abs));
      settings["publicKey.file"] = inWorkspace ? posix(relative(dir, abs)) : posix(abs);
    }
  }
  const algs = str(ctx.flags["algorithms"]);
  if (algs !== undefined) {
    const list = algs.split(",").map((x) => x.trim()).filter(Boolean);
    const bad = list.filter((a) => !(ASYMMETRIC_ALGORITHMS as readonly string[]).includes(a));
    if (!list.length || bad.length) throw new CliError(`--algorithms: unsupported ${bad.join(", ") || "(empty)"}`, `Asymmetric only: ${ASYMMETRIC_ALGORITHMS.join(", ")}`, 2);
    settings["algorithms"] = list;
  }
  const trusted = str(ctx.flags["trusted-hosts"]);
  if (trusted !== undefined) settings["jwks.trustedHosts"] = trusted.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

  // the document: an existing file must be a JSON object; nothing in it is touched except the identity settings
  let doc: Record<string, unknown> = {};
  if (existsSync(file)) {
    try { const v = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as unknown; if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("not a JSON object"); doc = v as Record<string, unknown>; }
    catch (e) { throw new CliError(`${rel(root, file)} cannot be read (${(e as Error).message}); nothing was written`, "Fix the file first", 1); }
  }
  const IDENTITY_PATHS = [["issuer"], ["audience"], ["algorithms"], ["jwks", "uri"], ["jwks", "trustedHosts"], ["publicKey", "file"]];
  const present = [
    ...IDENTITY_PATHS.filter((p) => get(doc, ["security", "authentication", ...p]) !== undefined).map((p) => `security.authentication.${p.join(".")}`),
    ...Object.keys((get(doc, ["security", "jwt"]) as Record<string, unknown> | undefined) ?? {}).map((k) => `security.jwt.${k}`),
  ];
  const force = ctx.flags["force"] === true;
  if (present.length && !force) {
    emit(ctx, { written: false, file: rel(root, file), refused: "existing identity settings", existing: present }, `refused: ${rel(root, file)} already declares ${present.join(", ")}\nnothing was written; review it with \`pso security:inspect\`, then re-run with --force to replace these settings (the rest of the file is kept)`);
    return 1;
  }
  const security = obj(doc, "security");
  const replaced = [...present];
  delete security["jwt"]; // the legacy spelling is superseded by security.authentication.*; two spellings of one setting are a trap
  const authn = obj(security, "authentication");
  delete authn["issuer"]; delete authn["audience"]; delete authn["algorithms"];
  if (authn["publicKey"] && typeof authn["publicKey"] === "object") delete (authn["publicKey"] as Record<string, unknown>)["file"];
  if (authn["jwks"] && typeof authn["jwks"] === "object") { delete (authn["jwks"] as Record<string, unknown>)["uri"]; delete (authn["jwks"] as Record<string, unknown>)["trustedHosts"]; }
  for (const k of ["publicKey", "jwks"]) if (authn[k] && typeof authn[k] === "object" && !Object.keys(authn[k] as object).length) delete authn[k];
  for (const [k, v] of Object.entries(settings)) { const parts = k.split("."); let cur = authn; for (const p of parts.slice(0, -1)) cur = obj(cur, p); cur[parts[parts.length - 1]!] = v; }
  const text = JSON.stringify(doc, null, 2) + "\n";

  // validate the result with the security runtime's loader, in a scratch copy of the orchestrator's configuration files
  const validateFor = environment ? [environment] : ["development", "production"];
  const results: Array<{ environment: string; status: "valid" | "invalid"; issues: ConfigIssue[]; warnings: ConfigIssue[] }> = [];
  const eff = effectiveProjectEnv(root, svc, process.env, environment ?? "development");
  const scratch = mkdtempSync(join(tmpdir(), "pso-secinit-"));
  try {
    for (const envName of validateFor) {
      for (const f of ["pso.config.json", `pso.config.${envName}.json`]) { const src = f === fileName ? undefined : join(dir, f); const target = join(scratch, f); if (src && existsSync(src)) writeFileSync(target, readFileSync(src)); else if (!src) writeFileSync(target, text); else rmSync(target, { force: true }); }
      // a relative key file is resolved against the orchestrator, not the scratch folder
      for (const f of ["pso.config.json", `pso.config.${envName}.json`]) {
        const t = join(scratch, f); if (!existsSync(t)) continue;
        const d = JSON.parse(readFileSync(t, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
        const pk = get(d, ["security", "authentication", "publicKey", "file"]);
        if (typeof pk === "string" && !ENV_REF.test(pk) && !isAbsolute(pk)) { ((d["security"] as Record<string, unknown>)["authentication"] as Record<string, { file: string }>)["publicKey"]!.file = resolve(dir, pk); writeFileSync(t, JSON.stringify(d)); }
      }
      // what the file says, without the PSO_JWT_* variables of this shell overriding it; ${env:NAME} references still resolve
      const env = Object.fromEntries(Object.entries(eff.env).filter(([k]) => !/^PSO_JWT_/.test(k) && !/^PSO_AUTH_/.test(k)));
      try { loadSecurityConfig({ projectDir: scratch, environment: envName, env }); results.push({ environment: envName, status: "valid", issues: [], warnings: [] }); }
      catch (x) {
        const all = x instanceof SecurityConfigError ? x.issues : [{ code: "PSO_SEC_ERROR", message: (x as Error).message }];
        const warnings = all.filter((i) => i.code === "PSO_SEC_ENV_MISSING");
        const issues = all.filter((i) => i.code !== "PSO_SEC_ENV_MISSING");
        results.push({ environment: envName, status: issues.length ? "invalid" : "valid", issues, warnings });
      }
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  // writing pso.config.json validates development (blocking) and production (the same file applies there too: reported, not blocking)
  const blocking = results.filter((r, i) => r.status === "invalid" && (environment !== undefined || i === 0));
  const advisory = results.filter((r, i) => r.status === "invalid" && environment === undefined && i > 0);
  const overriding = Object.values(ALIAS).filter((v) => eff.env[v] !== undefined && eff.env[v] !== "").map((v) => `${v} (${variableSource(eff, v) ?? "environment"})`);
  const notes = [
    ...results.flatMap((r) => r.warnings.map((w) => `${r.environment}: ${w.message} (set it where the orchestrator runs)`)),
    ...advisory.flatMap((r) => r.issues.map((i) => `${r.environment}: ${i.code}: ${i.message} (this file applies there too; override it in pso.config.${r.environment}.json)`)),
    ...(overriding.length ? [`these variables override what is written here: ${overriding.join(", ")}`] : []),
    ...(infra && !environment ? ["this workspace declares pso.infra.json: in development `pso dev` gives the services its identity provider unless the orchestrator selects its own key source"] : []),
    ...(!infra && !environment ? ["a key source in pso.config.json replaces the development identity under `pso dev` (pso dev:token tokens are then rejected); to keep it in development, write to --env production instead"] : []),
  ];
  const dry = ctx.flags["dry-run"] === true;
  const shown = Object.entries(settings).map(([k, v]) => `  security.authentication.${k.padEnd(18)} ${typeof v === "string" ? (k === "jwks.uri" && !ENV_REF.test(v) ? safeUrl(v) : v) : JSON.stringify(v)}`);
  if (blocking.length) {
    emit(ctx, { written: false, dryRun: dry, file: rel(root, file), settings, validation: results }, [`refused: the result would not be valid; ${rel(root, file)} was not changed`, ...blocking.flatMap((r) => r.issues.map((i) => `  ${r.environment}: ${i.code}: ${i.message}`))].join("\n"));
    return 1;
  }
  if (!dry) { const tmpFile = `${file}.${process.pid}.tmp`; writeFileSync(tmpFile, text); renameSync(tmpFile, file); }
  emit(ctx, { written: !dry, dryRun: dry, file: rel(root, file), settings, replaced, validation: results, notes }, [
    `${dry ? "[dry-run] would write" : "wrote"} ${rel(root, file)}${replaced.length ? ` (replacing ${replaced.join(", ")})` : ""}`,
    ...shown,
    `validated with the security runtime's loader: ${results.map((r) => `${r.environment} ${r.status}`).join(", ")}`,
    ...notes.map((n) => `note: ${n}`),
    "Spring and other services read PSO_JWT_ISSUER, PSO_JWT_AUDIENCE and PSO_JWT_JWKS_URI from their environment: set them where they run.",
    `next: pso security:inspect${environment ? ` --env ${environment}` : ""}; pso security:doctor${environment ? ` --env ${environment}` : ""} (contacts the key source)`,
  ].join("\n"));
  return 0;
}

// ------------------------------------------------------------------ commands

export const SECURITY_TOOL_COMMANDS: Record<string, Command> = {
  "security:init": {
    usage: "pso security:init --issuer <url> --audience <name[,name]> (--jwks-uri <url> | --public-key-file <path>) [--algorithms ES256,RS256] [--trusted-hosts <host,host>] [--env development|test|staging|production] [--service <orchestrator>] [--force] [--dry-run] [--json]",
    summary: "Write the identity provider of the orchestrator (issuer, audience, key source) into its pso.config.json, or pso.config.<env>.json with --env, after validating the result with the security runtime's loader. Refuses to replace existing settings without --force; never writes key material or credentials",
    next: "`pso security:inspect` shows the effective result; `pso security:doctor` contacts the key source",
    run: initCommand,
  },
  "security:inspect": {
    usage: "pso security:inspect [--env development|test|staging|production] [--service <name>] [--json]",
    summary: "Show the effective security configuration of every service with the source of each value: identity (issuer, audience, algorithms, key source), guards and scopes per route, CORS and TLS. Read-only, no network; secrets are shown as their source and size only",
    run(ctx) {
      const { root, config } = requireWorkspace(ctx);
      const environment = environmentFlag(ctx);
      const rows = selectServices(ctx, config).map((s) => {
        const e = effectiveProjectEnv(root, s, process.env, environment);
        return isOrchestrator(s) ? orchestratorInspection(root, config, s, environment, e) : s.runtime === "spring-boot" ? springInspection(root, s, environment, e) : variablesInspection(root, s, e);
      });
      emit(ctx, { environment, services: rows }, [`environment: ${environment}${levelZeroOf(root, environment) ? " (level 0: no pso.infra.json)" : ""}`, ...rows.flatMap((r) => ["", ...renderInspection(r as Record<string, unknown>)]), "", "Static: nothing was contacted. `pso security:doctor` checks the key source, the clock, a development token and certificate dates."].join("\n"));
      return 0;
    },
  },
  "security:doctor": {
    usage: "pso security:doctor [--env development|test|staging|production] [--service <name>] [--offline] [--json]",
    summary: "Diagnose the security setup: the static checks, then the key source answers (JWKS fetched as the runtime fetches it), the clock agrees with the identity provider's, a token from pso dev:token is accepted by the security runtime, certificates are within their dates. Each check is ok/warn/fail/skip with a fix (exit 1 on any fail)",
    async run(ctx) {
      const { root, config } = requireWorkspace(ctx);
      const environment = environmentFlag(ctx);
      const offline = ctx.flags["offline"] === true;
      const checks: DoctorCheck[] = [];
      const services = selectServices(ctx, config);
      // the static audit first (the same rules as security:check), as one check per service it concerns
      const findings = securityCheck(root, config, environment);
      for (const s of services) {
        const mine = findings.filter((f) => f.resource === s.path || f.resource.startsWith(`${s.path}/`));
        const hi = mine.filter((f) => f.severity === "critical" || f.severity === "high"), med = mine.filter((f) => f.severity === "medium");
        checks.push(hi.length ? { target: s.name, check: "static audit", status: "fail", detail: hi.map((f) => `${f.id} ${f.message}`).join("; "), remediation: hi[0]!.remediation } : med.length ? { target: s.name, check: "static audit", status: "warn", detail: med.map((f) => `${f.id} ${f.message}`).join("; "), remediation: med[0]!.remediation } : { target: s.name, check: "static audit", status: "ok", detail: `no high or medium findings (${mine.length} informational)` });
      }
      const ws = findings.filter((f) => !config.services.some((s) => f.resource === s.path || f.resource.startsWith(`${s.path}/`)) && (f.severity === "critical" || f.severity === "high"));
      if (ws.length && !str(ctx.flags["service"])) checks.push({ target: "workspace", check: "static audit", status: "fail", detail: ws.map((f) => `${f.id} ${f.resource}: ${f.message}`).join("; "), remediation: ws[0]!.remediation });
      for (const s of services) {
        const add = (c: Omit<DoctorCheck, "target">) => checks.push({ target: s.name, ...c });
        if (isOrchestrator(s)) await doctorOrchestrator(root, config, s, environment, offline, add);
        else if (s.runtime === "spring-boot") await doctorSpring(root, config, s, environment, offline, add);
      }
      // one block per service, in the workspace's order (the sort is stable: the order of the checks inside a block is kept)
      const order = (t: string): number => { const i = services.findIndex((s) => s.name === t); return i < 0 ? services.length : i; };
      checks.sort((x, y) => order(x.target) - order(y.target));
      const fail = checks.some((c) => c.status === "fail");
      const text = checks.map((c) => `${c.status.toUpperCase().padEnd(4)} ${c.target.padEnd(14)} ${c.check}: ${c.detail}${c.remediation && c.status !== "ok" ? `\n     ${"".padEnd(14)} fix: ${c.remediation}` : ""}`);
      emit(ctx, { environment, ok: !fail, checks }, [`environment: ${environment}`, ...text, fail ? "FAILED" : checks.some((c) => c.status === "warn") ? "OK with warnings" : "OK"].join("\n"));
      return fail ? 1 : 0;
    },
  },
};
