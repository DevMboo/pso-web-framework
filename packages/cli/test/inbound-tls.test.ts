import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { newCa, issue, type Ca, type Leaf } from "./pki.ts";
import { buildGateway, type Gw } from "./gw-fixture.ts";

/**
 * Inbound TLS on the orchestrator's own listener (PSO_HTTP_TLS_CERT_FILE / _KEY_FILE, and PSO_HTTP_TLS_CLIENT_CA_FILE for mutual TLS).
 * The documentation once said it did not exist while the runtime had it since 0.2.0; this test is what the "implemented" label rests on.
 */
let dir = "";
let gw: Gw;
let ca: Ca, other: Ca;
let server: Leaf, client: Leaf, intruder: Leaf;
const file = (name: string, content: string): string => { const p = join(dir, name); writeFileSync(p, content); return p; };
const children: Array<{ kill(signal?: NodeJS.Signals): boolean }> = [];

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "pso-inbound-tls-"));
  ca = await newCa("PSO inbound test CA");
  other = await newCa("Another CA");
  server = await issue(ca, { cn: "gateway", dns: ["localhost"], ips: ["127.0.0.1"], usage: "server" });
  client = await issue(ca, { cn: "edge", usage: "client" });
  intruder = await issue(other, { cn: "intruder", usage: "client" });
  gw = await buildGateway("pso-inbound-tls-gw-");
});
after(() => { for (const c of children) c.kill("SIGKILL"); gw?.dispose(); rmSync(dir, { recursive: true, force: true }); });

/** GET over HTTPS trusting the test CA, optionally presenting a client certificate. Resolves to the status code, or the TLS error code. */
function getTls(port: number, path: string, cert?: Leaf): Promise<number | string> {
  return new Promise((resolve) => {
    const req = httpsRequest({ host: "127.0.0.1", port, path, ca: ca.pem, ...(cert ? { cert: cert.certPem, key: cert.keyPem } : {}) }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); });
    req.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
    req.end();
  });
}
function getPlain(port: number, path: string): Promise<number | string> {
  return new Promise((resolve) => {
    const req = httpRequest({ host: "127.0.0.1", port, path }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); });
    req.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
    req.end();
  });
}

test("the orchestrator terminates TLS itself when a certificate and its key are configured, and no longer speaks plain HTTP", { timeout: 300_000 }, async () => {
  const run = await gw.start({ PSO_HTTP_TLS_CERT_FILE: file("tls.crt", server.certPem), PSO_HTTP_TLS_KEY_FILE: file("tls.key", server.keyPem) });
  children.push(run.child);
  try {
    assert.equal(await getTls(run.port, "/health/live"), 200, "HTTPS, verified against the test authority");
    assert.notEqual(await getPlain(run.port, "/health/live"), 200, "plain HTTP is not served on the TLS listener");
  } finally { run.child.kill("SIGKILL"); }
});

test("with a client authority the listener requires a client certificate it issued (inbound mutual TLS)", { timeout: 300_000 }, async () => {
  const run = await gw.start({
    PSO_HTTP_TLS_CERT_FILE: file("tls2.crt", server.certPem), PSO_HTTP_TLS_KEY_FILE: file("tls2.key", server.keyPem), PSO_HTTP_TLS_CLIENT_CA_FILE: file("client-ca.crt", ca.pem),
  });
  children.push(run.child);
  try {
    assert.equal(await getTls(run.port, "/health/live", client), 200, "a client certificate from the configured authority is accepted");
    assert.notEqual(await getTls(run.port, "/health/live"), 200, "no client certificate: refused during the handshake");
    assert.notEqual(await getTls(run.port, "/health/live", intruder), 200, "a certificate from another authority: refused");
  } finally { run.child.kill("SIGKILL"); }
});

test("a certificate without its key is a start-up error, never a silent fallback to plain HTTP", { timeout: 300_000 }, async () => {
  await assert.rejects(gw.start({ PSO_HTTP_TLS_CERT_FILE: file("only.crt", server.certPem) }), (e: Error) => /PSO_HTTP_TLS_CERT_FILE and PSO_HTTP_TLS_KEY_FILE must be set together/.test(e.message));
  await assert.rejects(gw.start({ PSO_HTTP_TLS_CERT_FILE: join(dir, "missing.crt"), PSO_HTTP_TLS_KEY_FILE: join(dir, "missing.key") }), (e: Error) => /cannot be read/.test(e.message));
});
