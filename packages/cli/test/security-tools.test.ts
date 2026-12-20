import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { pso, tmp } from "./helpers.ts";
import { mavenCveRow } from "../src/commands-security.ts";
import type { ScanExec } from "@pso/deploy";

/**
 * security:init, security:inspect, security:doctor and the Maven CVE scan of security:audit, run against real generated workspaces.
 * Nothing here is mocked except the OSV-Scanner executable (it is not installed on every machine): a fake one is either injected
 * (unit level) or a real process standing in for it (command level).
 */
const dirs: string[] = [];
const servers: Server[] = [];
after(() => {
  for (const s of servers) s.close();
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* OS reaps temp */ } }
});
for (const k of Object.keys(process.env)) if (k.startsWith("PSO_JWT_") || k === "PSO_ENV" || k === "PSO_OSV_SCANNER") delete process.env[k];

async function ws(): Promise<string> {
  const base = tmp("pso-sectools-"); dirs.push(base);
  await pso(base, "create", "workspace", "w", "--layout", "flat");
  const root = join(base, "w");
  await pso(root, "create", "service", "users", "--structure", "legacy");
  await pso(root, "create", "orchestrator", "gw", "--structure", "legacy");
  await pso(root, "make:resource", "orders", "--service", "users", "--scopes", "orders:read");
  return root;
}
const json = <T>(r: { out: string }): T => JSON.parse(r.out) as T;

/** A JWKS endpoint on loopback; `skewMs` shifts the Date header it sends (the identity provider's clock). */
async function jwksServer(o: { skewMs?: number } = {}): Promise<{ uri: string; server: Server }> {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "ES256", use: "sig" };
  const server = createServer((req, res) => {
    if (o.skewMs) res.setHeader("date", new Date(Date.now() + o.skewMs).toUTCString());
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  const a = server.address() as { port: number };
  return { uri: `http://127.0.0.1:${a.port}/jwks`, server };
}

// ------------------------------------------------------------------ init

test("init: without identity flags it explains where the identity comes from (level 0) and writes nothing", async () => {
  const root = await ws();
  const r = await pso(root, "security:init");
  assert.equal(r.code, 2);
  assert.match(r.err, /pso dev` gives the orchestrator its development identity/);
  assert.match(r.err, /pso dev:token/);
  assert.equal((await pso(root, "security:init", "--issuer", "https://idp.test/")).code, 2, "a partial identity is refused");
  assert.ok(!existsSync(join(root, "gw/pso.config.production.json")));
});

test("init: dry-run, write, refusal without --force, --force keeps the rest of the file and drops the legacy keys", async () => {
  const root = await ws();
  const file = join(root, "gw/pso.config.production.json");
  const args = ["--env", "production", "--issuer", "https://idp.test/realms/main", "--audience", "shop,admin", "--jwks-uri", "https://idp.test/realms/main/certs"];
  const dry = await pso(root, "security:init", ...args, "--dry-run", "--json");
  assert.equal(dry.code, 0, dry.err);
  assert.equal(json<{ written: boolean }>(dry).written, false);
  assert.ok(!existsSync(file), "dry-run writes nothing");

  const w = await pso(root, "security:init", ...args);
  assert.equal(w.code, 0, w.err);
  assert.match(w.out, /validated with the security runtime's loader: production valid/);
  const doc = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(doc.security.authentication, { issuer: "https://idp.test/realms/main", audience: ["shop", "admin"], jwks: { uri: "https://idp.test/realms/main/certs" } });

  // existing settings are never replaced silently
  writeFileSync(file, JSON.stringify({ ...doc, server: { port: 3000 }, security: { ...doc.security, jwt: { issuer: "old" } } }, null, 2));
  const before = readFileSync(file, "utf8");
  const refused = await pso(root, "security:init", ...args);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /already declares security\.authentication\.issuer.*security\.jwt\.issuer/s);
  assert.equal(readFileSync(file, "utf8"), before, "the file is unchanged");

  const forced = await pso(root, "security:init", "--env", "production", "--issuer", "https://idp2.test/", "--audience", "shop", "--jwks-uri", "https://idp2.test/jwks", "--force");
  assert.equal(forced.code, 0, forced.err + forced.out);
  const after2 = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(after2.server.port, 3000, "other settings are kept");
  assert.equal(after2.security.jwt, undefined, "the legacy block is removed");
  assert.equal(after2.security.authentication.issuer, "https://idp2.test/");
  assert.equal(after2.security.authentication.audience, "shop");
});

test("init: an invalid result is refused by the runtime's own loader; key material, credentials and the development issuer are never written", async () => {
  const root = await ws();
  const file = join(root, "gw/pso.config.production.json");
  // JWKS host not bound to the issuer, and plain http in production
  const bad = await pso(root, "security:init", "--env", "production", "--issuer", "https://idp.test/", "--audience", "a", "--jwks-uri", "https://keys.other.test/jwks");
  assert.equal(bad.code, 1);
  assert.match(bad.out, /PSO_SEC_JWKS_HOST/);
  assert.equal((await pso(root, "security:init", "--env", "production", "--issuer", "https://idp.test/", "--audience", "a", "--jwks-uri", "http://idp.test/jwks")).code, 1);
  assert.ok(!existsSync(file), "nothing written");
  // the same host is fine once it is trusted
  assert.equal((await pso(root, "security:init", "--env", "production", "--issuer", "https://idp.test/", "--audience", "a", "--jwks-uri", "https://keys.other.test/jwks", "--trusted-hosts", "keys.other.test")).code, 0);

  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  mkdirSync(join(root, "keys"), { recursive: true });
  writeFileSync(join(root, "keys/idp.private.pem"), privateKey.export({ format: "pem", type: "pkcs8" }));
  writeFileSync(join(root, "keys/idp.public.pem"), publicKey.export({ format: "pem", type: "spki" }));
  const priv = await pso(root, "security:init", "--env", "staging", "--issuer", "https://idp.test/", "--audience", "a", "--public-key-file", join(root, "keys/idp.private.pem"));
  assert.equal(priv.code, 1);
  assert.match(priv.err, /PRIVATE key/);
  assert.ok(!(priv.out + priv.err).includes("BEGIN"), "no key material printed");
  assert.equal((await pso(root, "security:init", "--env", "staging", "--issuer", "https://idp.test/", "--audience", "a", "--jwks-uri", "https://u:p@idp.test/jwks")).code, 2, "credentials in the URL");
  assert.equal((await pso(root, "security:init", "--env", "staging", "--issuer", "urn:pso:dev:w", "--audience", "w", "--jwks-uri", "https://idp.test/jwks")).code, 1, "the development issuer");
  assert.ok(!existsSync(join(root, "gw/pso.config.staging.json")));

  // a public key file is written relative to the orchestrator and validated where it really is
  const pub = await pso(root, "security:init", "--env", "staging", "--issuer", "https://idp.test/", "--audience", "a", "--public-key-file", join(root, "keys/idp.public.pem"), "--json");
  assert.equal(pub.code, 0, pub.out + pub.err);
  assert.equal(JSON.parse(readFileSync(join(root, "gw/pso.config.staging.json"), "utf8")).security.authentication.publicKey.file, "../keys/idp.public.pem");
});

// ------------------------------------------------------------------ inspect

test("inspect: effective values with their source, key file as fingerprint, secrets as source only", async () => {
  const root = await ws();
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  writeFileSync(join(root, "gw/idp.pem"), publicKey.export({ format: "pem", type: "spki" }));
  writeFileSync(join(root, "gw/pso.config.json"), JSON.stringify({ security: { authentication: { issuer: "${env:IDP_ISSUER}", publicKey: { file: "idp.pem" }, algorithms: ["ES256"] } } }));
  writeFileSync(join(root, "gw/.env"), "IDP_ISSUER=https://idp.test/\nPSO_JWT_AUDIENCE=shop\n");
  const secret = `s3cr3t-${randomUUID()}`;
  const yml = join(root, "users/src/main/resources/application.yml");
  writeFileSync(yml, readFileSync(yml, "utf8").replace(/^server:\n/m, "server:\n  ssl:\n    enabled: true\n    key-store: classpath:ks.p12\n    key-store-password: ${KS_PASS:}\n"));
  writeFileSync(join(root, "users/.env"), `KS_PASS=${secret}\nPSO_JWT_ISSUER=https://idp.test/\n`);

  const r = await pso(root, "security:inspect", "--json");
  assert.equal(r.code, 0, r.err);
  assert.ok(!r.out.includes(secret), "the key store password is never printed");
  assert.ok(!r.out.includes("BEGIN PUBLIC KEY"));
  const doc = json<{ services: Array<Record<string, any>> }>(r);
  const gw = doc.services.find((s) => s.service === "gw")!;
  assert.equal(gw.status, "valid");
  assert.equal(gw.sources.issuer.value, "https://idp.test/");
  assert.match(gw.sources.issuer.source, /gw\/pso\.config\.json -> \$\{env:IDP_ISSUER\} \(gw\/\.env\)/);
  assert.match(gw.sources.audience.source, /PSO_JWT_AUDIENCE \(gw\/\.env\)/);
  assert.equal(gw.key.kind, "pem");
  assert.match(gw.key.fingerprintSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(gw.routes.guarded, [{ guard: "jwt", routes: gw.routes.guarded[0].routes, scopes: ["orders:read"] }]);
  const users = doc.services.find((s) => s.service === "users")!;
  assert.equal(users.kind, "spring-service");
  assert.equal(users.jwt.issuer.value, "https://idp.test/");
  assert.match(users.jwt.issuer.source, /PSO_JWT_ISSUER \(users\/\.env\)/);
  assert.equal(users.tls.keyStorePassword.set, true);
  assert.equal(users.tls.keyStorePassword.value, undefined);

  const text = await pso(root, "security:inspect");
  assert.ok(!text.out.includes(secret));
  assert.match(text.out, /key store password set \(KS_PASS \(users\/\.env\) via application\.yml\), value not shown/);
  assert.equal((await pso(root, "security:inspect", "--service", "nope")).code, 2);
});

// ------------------------------------------------------------------ doctor

test("doctor, level 0: before the development identity exists nothing is claimed; afterwards a dev token is really verified", async () => {
  const root = await ws();
  const before = await pso(root, "security:doctor", "--json");
  const b = json<{ checks: Array<{ target: string; check: string; status: string }> }>(before);
  assert.equal(b.checks.find((c) => c.target === "gw" && c.check === "dev token")!.status, "warn", "not verified is not ok");
  assert.ok(!existsSync(join(root, ".infra/identity/dev/signing-key.pem")), "doctor creates no key");

  assert.equal((await pso(root, "dev:token")).code, 0);
  const r = await pso(root, "security:doctor");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /OK   gw +dev token: a token from pso dev:token is accepted/);
  assert.match(r.out, /OK   gw +key source: http:\/\/127\.0\.0\.1:\d+\/\.well-known\/jwks\.json \(served by this command/);
  assert.doesNotMatch(r.out, /eyJ/, "the token is never printed");

  // an issuer the project sets itself breaks pso dev:token: reported as a failure with the fix
  writeFileSync(join(root, "gw/.env"), "PSO_JWT_ISSUER=https://someone-else.test/\n");
  const broken = await pso(root, "security:doctor", "--service", "gw");
  assert.equal(broken.code, 1, broken.out);
  assert.match(broken.out, /FAIL gw +dev token: a token from pso dev:token would be rejected/);
});

test("doctor, a declared provider: key source, clock skew, unreachable endpoint", async () => {
  const root = await ws();
  const { uri, server } = await jwksServer({ skewMs: -120_000 });
  writeFileSync(join(root, "gw/pso.config.staging.json"), JSON.stringify({ security: { authentication: { issuer: "http://127.0.0.1/", audience: "a", jwks: { uri }, algorithms: ["ES256"] } } }));
  const r = await pso(root, "security:doctor", "--env", "staging", "--service", "gw", "--json");
  const checks = json<{ ok: boolean; checks: Array<{ check: string; status: string; detail: string }> }>(r).checks;
  const by = (n: string) => checks.find((c) => c.check === n)!;
  assert.equal(by("configuration").status, "ok", JSON.stringify(checks));
  assert.equal(by("key source").status, "ok");
  assert.match(by("key source").detail, /1 key\(s\) \(kid k1\); 1 usable with ES256/);
  assert.equal(by("clock").status, "warn", "two minutes of skew is beyond the 5 s tolerance");
  assert.match(by("clock").detail, /ahead of/);
  assert.equal(by("dev token").status, "skip");
  assert.equal(r.code, 0);

  const offline = json<{ checks: Array<{ check: string; status: string }> }>(await pso(root, "security:doctor", "--env", "staging", "--service", "gw", "--offline", "--json")).checks;
  assert.equal(offline.find((c) => c.check === "key source")!.status, "skip");

  await new Promise<void>((done) => server.close(() => done()));
  const down = await pso(root, "security:doctor", "--env", "staging", "--service", "gw");
  assert.equal(down.code, 1);
  assert.match(down.out, /FAIL gw +key source: .*jwks_/);
  assert.match(down.out, /fix: /);
});

test("doctor: inbound TLS certificate dates of the orchestrator listener", async () => {
  const root = await ws();
  assert.equal((await pso(root, "tls:init", "--dev", "--days", "10")).code, 0);
  const tlsDir = join(root, "tls");
  // tls:init issues certificates for the services; any of them stands in for the listener's certificate here
  const crt = readdirSync(tlsDir, { recursive: true }).map(String).find((f) => /tls\.crt$/.test(f));
  assert.ok(crt, `a service certificate in ${readdirSync(tlsDir, { recursive: true }).join(",")}`);
  writeFileSync(join(root, "gw/.env"), `PSO_HTTP_TLS_CERT_FILE=${join(tlsDir, crt!).replace(/\\/g, "/")}\nPSO_HTTP_TLS_KEY_FILE=${join(tlsDir, "missing.key").replace(/\\/g, "/")}\n`);
  const r = await pso(root, "security:doctor", "--service", "gw", "--offline");
  assert.match(r.out, /WARN gw +certificate: inbound TLS .*expires .*\(in \d day\(s\)\)/, r.out);
  assert.match(r.out, /FAIL gw +inbound TLS: private key .*missing\.key does not exist/);
  assert.equal(r.code, 1);
});

// ------------------------------------------------------------------ audit: Maven CVE scan

const osvJson = (vulns: Array<{ id: string; score: string; name: string }>) => JSON.stringify({ results: [{ packages: vulns.map((v) => ({ package: { name: v.name, version: "1.0" }, vulnerabilities: [{ id: v.id, summary: `${v.id} summary` }], groups: [{ ids: [v.id], max_severity: v.score }] })) }] });
const fake = (scan: ReturnType<ScanExec>): ScanExec => (_cmd, args) => (args[0] === "--version" ? { status: 0, stdout: "osv-scanner version: 2.2.1", stderr: "" } : scan);

test("maven cve scan: findings with severity, a clean scan, and every way it can fail to run is `unavailable`, never `ok`", () => {
  const found = mavenCveRow("users", "/x", { exec: fake({ status: 1, stdout: osvJson([{ id: "GHSA-low", score: "2.0", name: "a:b" }, { id: "GHSA-crit", score: "9.8", name: "c:d" }]), stderr: "" }) });
  assert.equal(found.status, "findings");
  assert.equal(found.tool, "maven cve scan (osv-scanner 2.2.1)");
  assert.deepEqual(found.findings!.map((f) => `${f.id}:${f.severity}`), ["GHSA-crit:critical", "GHSA-low:low"], "most severe first");
  assert.match(found.detail, /2 advisory\(ies\) in 2 package\(s\): 1 critical, 1 low; osv\.dev/);

  const clean = mavenCveRow("users", "/x", { exec: fake({ status: 0, stdout: osvJson([]), stderr: "" }) });
  assert.equal(clean.status, "ok");
  assert.match(clean.detail, /no known vulnerabilities/);

  const missing = mavenCveRow("users", "/x", { exec: () => ({ status: null, stdout: "", stderr: "", error: "spawn osv-scanner ENOENT" }) });
  assert.equal(missing.status, "unavailable");
  assert.match(missing.detail, /not installed .* on this machine.*NOT scanned/);
  const offline = mavenCveRow("users", "/x", { exec: fake({ status: 127, stdout: "", stderr: "dial tcp: lookup api.osv.dev: no such host" }) });
  assert.equal(offline.status, "unavailable");
  assert.match(offline.detail, /osv\.dev\) could not be reached/);
  assert.equal(mavenCveRow("users", "/x", { exec: fake({ status: null, stdout: "", stderr: "", error: "ETIMEDOUT", timedOut: true }), timeoutMs: 1000 }).status, "unavailable");
});

test("security:audit runs the Maven CVE scan through a real scanner process and fails on its findings; --strict fails when it cannot run", async () => {
  const root = await ws();
  // OSV-Scanner is not installed here: the scan is unavailable, said so, and does not pass
  process.env["PSO_OSV_SCANNER"] = join(root, "no-such-osv-scanner");
  try {
    const none = json<{ ok: boolean; complete: boolean; report: Array<{ tool: string; status: string; detail: string }> }>(await pso(root, "security:audit", "--json"));
    const row = none.report.find((r) => r.tool.startsWith("maven cve scan"))!;
    assert.equal(row.status, "unavailable");
    assert.match(row.detail, /NOT scanned/);
    assert.equal(none.complete, false);
    assert.equal((await pso(root, "security:audit", "--strict")).code, 1);

    // a stand-in scanner: node runs ./scan in the service folder (the adapter calls `<scanner> scan --format json --recursive <dir>`)
    process.env["PSO_OSV_SCANNER"] = process.execPath;
    writeFileSync(join(root, "users/scan"), `process.stdout.write(${JSON.stringify(osvJson([{ id: "GHSA-test-high", score: "7.5", name: "org.example:lib" }]))}); process.exitCode = 1;\n`);
    const r = await pso(root, "security:audit");
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /FINDINGS +users +maven cve scan \(osv-scanner [\d.]+\): 1 advisory\(ies\) in 1 package\(s\): 1 high/);
    assert.match(r.out, /HIGH +GHSA-test-high +org\.example:lib@1\.0/);
  } finally { delete process.env["PSO_OSV_SCANNER"]; }
});
