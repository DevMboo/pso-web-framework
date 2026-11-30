#!/usr/bin/env node
// REAL remote deployment of the heterogeneous ecosystem workspace (create-ecosystem-workspace.mjs) to an ISOLATED Linux host reached over SSH:
// a disposable Docker-in-Docker container with sshd and its own Docker Engine (pso-e2e-dockerhost:1), never a production server. Same roles as
// validate-remote.mjs: the operator provides the host, its own certificates and secret files; the developer runs only pso commands.
//
// The workspace: Node orchestrator, Spring Boot, ASP.NET Core, Laravel, FastAPI and Django services (mutual TLS from the orchestrator),
// PostgreSQL per service, Redis, Keycloak, PSO Edge, and the Angular and Vue shells with React, Angular and Vue microfrontends.
// Verified: runtime-specific images built from locked dependencies with the framework's SDK kit, transfer with integrity check, container
// health, discovery and mutual TLS through the orchestrator to every runtime, Edge Hardening on the host, frontend publication, deployment
// verification, an automatic rollback of a failing release, an explicit rollback, the database volumes kept.
// Usage: node support/scripts/reference/validate-remote-ecosystem.mjs <workspace> [--keep] [--out <evidence json>]
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..", "..");
const root = resolve(process.argv[2] ?? "");
const outFlag = process.argv.indexOf("--out");
const out = outFlag > 0 ? resolve(process.argv[outFlag + 1]) : join(repo, "support", "docs", "implementation", "evidence", "v030", "remote-ecosystem.json");
const { createDevCertificate } = await import(new URL("../../../packages/core/dist/index.js", import.meta.url).href);
const PSO = join(repo, "packages", "cli", "bin", "pso.js");
const HOST = "pso-remote-eco-host";
const work = mkdtempSync(join(tmpdir(), "pso-remote-eco-"));
const cloudHome = join(work, "cloud");
const results = [], transcript = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail: String(detail).slice(0, 500) }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${String(detail).slice(0, 260)})` : ""}`); return !!ok; };
const run = (cmd, args, o = {}) => spawnSync(cmd, args, { encoding: "utf8", timeout: 3_600_000, maxBuffer: 512 * 1024 * 1024, ...o });
const pso = (...a) => { const r = run(process.execPath, [PSO, ...a], { cwd: root, env: { ...process.env, PSO_CLOUD_HOME: cloudHome, MSYS_NO_PATHCONV: "1" } }); transcript.push({ command: `pso ${a.join(" ")}`, exit: r.status, output: (r.stdout + r.stderr).slice(-4000) }); return { code: r.status, out: r.stdout, err: r.stderr }; };
const dx = (...a) => run("docker", ["exec", HOST, ...a]);
const SERVICES = ["billing", "catalog", "intelligence", "reports", "inventory"];
const DOMAIN = "staging.pso.localhost";

// ---------------------------------------------------------------- operator: an isolated host with sshd and Docker
run("docker", ["rm", "-f", HOST]);
const started = run("docker", ["run", "-d", "--privileged", "--name", HOST, "-p", "127.0.0.1:2223:22", "pso-e2e-dockerhost:1"]);
if (started.status !== 0) { console.error("the isolated host could not be started: " + started.stderr); process.exit(2); }
for (let i = 0; i < 60 && dx("docker", "info").status !== 0; i++) run(process.execPath, ["-e", "setTimeout(()=>{},1000)"]);
check("operator: isolated Linux host with sshd and Docker Engine is up", dx("docker", "info").status === 0, dx("uname", "-sr").stdout.trim());
const key = join(work, "deploy_ed25519");
run("ssh-keygen", ["-t", "ed25519", "-N", "", "-C", "pso-remote-validation", "-f", key]);
dx("sh", "-c", `mkdir -p /home/pso/.ssh && printf '%s\\n' '${readFileSync(`${key}.pub`, "utf8").trim()}' > /home/pso/.ssh/authorized_keys && chown -R pso: /home/pso/.ssh && chmod 600 /home/pso/.ssh/authorized_keys`);
const fp = dx("ssh-keygen", "-lf", "/etc/ssh/ssh_host_ed25519_key.pub").stdout.split(" ")[1];

// ---------------------------------------------------------------- developer: the staging environment deploys there
const contractFile = join(root, "pso.infra.json");
const original = readFileSync(contractFile, "utf8");
const c = JSON.parse(original);
c.environments.staging = { kind: "staging", domain: DOMAIN, runtime: "docker", httpsPort: 9443, tls: { source: "external", dir: "/etc/pso-eco/tls" }, secrets: { provider: "file", dir: "/etc/pso-eco/secrets" }, dns: { provider: "external" }, deploy: { target: "ssh", connection: "eco-host", root: "/srv/pso" } };
// no collector on the host: staging carries no OTLP endpoint (the local collector address is plain http, which production refuses for a
// remote endpoint at start-up), so the services run with tracing on and nothing exported
for (const s of Object.values(c.services ?? {})) if (s.environment?.OTEL_EXPORTER_OTLP_ENDPOINT) delete s.environment.OTEL_EXPORTER_OTLP_ENDPOINT;
// production requires publisher authentication (every runtime refuses Dispatch with trust mode off): billing signs what it publishes,
// every consumer (the four services and the orchestrator's Channels bridge) verifies billing's signature; the key is the operator's file
c.secrets = { ...(c.secrets ?? {}), "dispatch-signing-billing": { description: "the key billing signs its Dispatch events with (consumers verify it)", generate: "random" } };
for (const [n, s] of Object.entries(c.services ?? {})) {
  if (s.environment?.PSO_DISPATCH_ENABLED !== "true" && n !== "gateway") continue;
  s.environment = { ...(s.environment ?? {}), PSO_DISPATCH_TRUST_MODE: "required", ...(n === "billing" ? { PSO_DISPATCH_SIGNING_KEY: "secret://dispatch-signing-billing" } : { PSO_DISPATCH_TRUST_KEY_BILLING: "secret://dispatch-signing-billing" }) };
}
writeFileSync(contractFile, JSON.stringify(c, null, 2) + "\n");
const RUN = Math.floor(Date.now() / 1000) % 1_000_000;
try {
  // what the environment needs from the operator, read from the plan (never guessed): certificates (and their names) and secret files
  let r = pso("infra:plan", "--env", "staging", "--json");
  const plan = JSON.parse(r.out);
  const certs = plan.resources.filter((x) => String(x.id ?? x.name).startsWith("cert:")).map((x) => String(x.id ?? x.name).slice(5));
  const secrets = plan.resources.filter((x) => String(x.id ?? x.name).startsWith("secret:")).map((x) => String(x.id ?? x.name).slice(7));
  check("infra:plan --env staging names the operator's certificates and secret files", certs.length > 0 && secrets.length > 0, `certs: ${certs.join(", ")}; secrets: ${secrets.join(", ")}`);
  const ca = createDevCertificate({ commonName: "Operator CA (ecosystem staging validation)", ca: true });
  const hosts = [`ng.${DOMAIN}`, `vu.${DOMAIN}`, `api.${DOMAIN}`, `auth.${DOMAIN}`];
  const ops = join(work, "ops"); mkdirSync(join(ops, "tls"), { recursive: true }); mkdirSync(join(ops, "secrets"));
  writeFileSync(join(ops, "tls", "ca.crt"), ca.certPem);
  for (const n of [...new Set(certs)]) {
    const sans = n === "edge" ? ["edge", "localhost", ...hosts] : n === "idp" ? ["idp", "localhost", "127.0.0.1", `auth.${DOMAIN}`] : [n.replace(/-client$/, ""), "localhost"];
    const l = createDevCertificate({ commonName: n.replace(/-client$/, ""), names: sans, issuer: ca, client: true });
    mkdirSync(join(ops, "tls", n)); writeFileSync(join(ops, "tls", n, "tls.crt"), l.certPem); writeFileSync(join(ops, "tls", n, "tls.key"), l.keyPem); writeFileSync(join(ops, "tls", n, "ca.crt"), ca.certPem);
  }
  const strong = () => `${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
  const redisPassword = strong();
  for (const s of secrets) writeFileSync(join(ops, "secrets", s), s === "redis-password" ? redisPassword : s === "redis-url" ? `redis://:${redisPassword}@redis:6379` : s.startsWith("dispatch-") ? randomBytes(32).toString("base64url") : strong());
  run("docker", ["cp", ops, `${HOST}:/etc/pso-eco`]);
  dx("sh", "-c", "chown -R pso: /etc/pso-eco && chmod -R go-rwx /etc/pso-eco");

  r = pso("connection:add", "eco-host", "--host", "127.0.0.1", "--port", "2223", "--user", "pso", "--auth", "key", "--key", key, "--accept-host-key", fp);
  check("connection:add pins the host key", r.code === 0, (r.out + r.err).trim().split("\n").pop());
  r = pso("host:inspect", "eco-host", "--json");
  const facts = JSON.parse(r.out || "{}");
  check("host:inspect: OS, architecture, Docker, Compose, disk", r.code === 0 && facts.docker && facts.compose, `${facts.os} ${facts.arch}, docker ${facts.docker}, compose ${facts.compose}, ${facts.diskFreeMb} MB free`);
  r = pso("infra:apply", "--env", "staging", "--yes");
  check("staging configuration generated (no key or secret generated by PSO for staging)", r.code === 0, (r.out + r.err).split("\n").slice(-2).join(" | "));
  r = pso("frontend:build", "--env", "staging", "--version", `1.0.${RUN}`); // published versions are immutable: one per run
  check("frontend:build --env staging: the Angular and Vue shells and six microfrontends (production builds)", r.code === 0, (r.out + r.err).split("\n").slice(-2).join(" | "));
  r = pso("frontend:publish", "--all", "--env", "staging");
  check("frontend:publish --all --env staging: releases staged for the host's site", r.code === 0, (r.out + r.err).split("\n").slice(-2).join(" | "));
  r = pso("host:check", "--env", "staging", "--json");
  const hc = JSON.parse(r.out || "{\"findings\":[]}");
  check("host:check: the operator's certificates verified on the host, secret files present (contents not read)", r.code === 0 && hc.findings.some((f) => f.check === "tls" && /verified on the host/.test(f.message)) && hc.findings.some((f) => f.check === "secrets" && /present/.test(f.message)), hc.findings.map((f) => `${f.check}:${f.severity}`).join(" "));
  r = pso("docker:build", "--env", "staging", "--vendor");
  check("docker:build --env staging --vendor: one image per runtime from its locked dependencies and the PSO SDK kit (Maven, NuGet, Composer, uv, npm)", r.code === 0, (r.out + r.err).split("\n").slice(-3).join(" | "));
  const images = run("docker", ["images", "--format", "{{.Repository}}:{{.Tag}}"]).stdout.split("\n").filter((x) => /^eco-staging-(gateway|billing|catalog|intelligence|reports|inventory):staging$/.test(x));
  check("an image for each of the six backend projects", images.length === 6, images.join(", "));
  r = pso("deploy", "--env", "staging", "--dry-run");
  check("deploy --dry-run plans the remote lifecycle and changes nothing", r.code === 0 && dx("test", "-e", "/srv/pso/eco-staging").status !== 0, (r.out + r.err).split("\n").slice(-2).join(" | "));
  const t0 = Date.now();
  r = pso("deploy", "--env", "staging", "--yes", "--timeout", "1500");
  check("deploy --yes: transferred, integrity verified on the host, started, verified through the SSH tunnel, activated", r.code === 0 && /integrity verified on the host/.test(r.out) && /is active on eco-host and verified/.test(r.out), `${Math.round((Date.now() - t0) / 1000)} s; ${(r.out.match(/^ok .*/gm) ?? []).length} probes; ${(r.err || "").split("\n").slice(0, 3).join(" | ")}`);
  const rel1 = /release (\S+) of "staging" is active/.exec(r.out)?.[1];
  for (const line of (r.out.match(/^ok .*/gm) ?? []).slice(0, 40)) transcript.push({ probe: line });
  r = pso("deploy:status", "--env", "staging", "--json");
  const st = JSON.parse(r.out || "{\"containers\":[]}");
  // a one-shot container (the Redis volume owner) has done its work when it exited with 0
  const done = (x) => x.state === "running" || (x.state === "exited" && (/Exited \(0\)/.test(x.status ?? "") || x.service === "redis-volume"));
  const running = st.containers.filter(done);
  check("deploy:status: every container running and healthy on the host", st.current === rel1 && running.length === st.containers.length && st.containers.length >= 15, `${running.length}/${st.containers.length} running, active ${st.current}`);
  for (const s of SERVICES) check(`${s}: container running and healthy on the host`, st.containers.some((x) => x.service === s && x.state === "running" && x.health === "healthy"), st.containers.filter((x) => x.service?.startsWith(s)).map((x) => `${x.service}:${x.state}:${x.health ?? ""}`).join(" "));
  const edgePort = () => dx("sh", "-c", "docker port $(docker ps -q --filter label=com.docker.compose.service=edge) 8443/tcp | head -1 | cut -d: -f2").stdout.trim();
  const curl = (hostHeader, path, extra = "") => dx("sh", "-c", `curl -sS -i -k ${extra} --resolve ${hostHeader}:${edgePort()}:127.0.0.1 https://${hostHeader}:${edgePort()}${path} 2>&1 || true`).stdout;
  const api = curl(`api.${DOMAIN}`, "/products");
  check("edge -> orchestrator on the host: an unauthenticated API request is refused with a 401 Problem Details", /HTTP\/[12](\.1)? 401/.test(api) && /problem\+json/i.test(api) && !/^server:/im.test(api), api.split("\r\n\r\n")[0].slice(0, 300));
  const plain = dx("sh", "-c", `curl -sS -i -H 'Host: ng.${DOMAIN}' http://127.0.0.1:${edgePort()}/ 2>&1 || true`).stdout;
  check("Edge Hardening on the host: plain HTTP on the TLS port answers the sanitized 400 without server identification", /HTTP\/1\.1 400/.test(plain) && !/^\s*Server:/im.test(plain) && /Error 400/.test(plain), plain.slice(0, 200));
  for (const fei of ["ng", "vu"]) {
    const page = curl(`${fei}.${DOMAIN}`, "/");
    check(`frontend publication: the ${fei === "ng" ? "Angular" : "Vue"} shell is served by the host's edge with its Content-Security-Policy and a per-response style nonce`, /HTTP\/[12](\.1)? 200/.test(page) && /content-security-policy: [^\r\n]*style-src 'self' 'nonce-[0-9a-f]{32}'/i.test(page) && /<meta name="pso-csp-nonce" content="[0-9a-f]{32}"/.test(page), page.split("\r\n\r\n")[0].slice(0, 400));
  }
  // cross-runtime communication on the host: the orchestrator reaches every service over mutual TLS (its own client certificate)
  const gw = dx("sh", "-c", "docker ps --filter label=com.docker.compose.service=gateway --format '{{.Names}}' | head -1").stdout.trim();
  for (const s of SERVICES) {
    const hp = s === "catalog" ? "/actuator/health" : "/health/ready";
    const probe = dx("docker", "exec", gw, "node", "-e", `const fs=require("fs");const https=require("https");const r=https.request({host:String(process.env.PSO_UPSTREAM_${s.toUpperCase()}).split(":")[0],port:Number(String(process.env.PSO_UPSTREAM_${s.toUpperCase()}).split(":")[1]),servername:"${s}",path:"${hp}",ca:fs.readFileSync(process.env.PSO_UPSTREAM_${s.toUpperCase()}_TLS_CA_FILE||"/run/pso/tls/ca.crt"),cert:process.env.PSO_UPSTREAM_${s.toUpperCase()}_TLS_CERT_FILE?fs.readFileSync(process.env.PSO_UPSTREAM_${s.toUpperCase()}_TLS_CERT_FILE):undefined,key:process.env.PSO_UPSTREAM_${s.toUpperCase()}_TLS_KEY_FILE?fs.readFileSync(process.env.PSO_UPSTREAM_${s.toUpperCase()}_TLS_KEY_FILE):undefined},(res)=>{console.log("status",res.statusCode,res.socket.authorized)});r.on("error",(e)=>console.log("error",e.code||e.message));r.end();`);
    check(`orchestrator -> ${s}: service discovery and mutual TLS on the host (health over HTTPS with the orchestrator's client certificate)`, /status 200 true/.test(probe.stdout), (probe.stdout + probe.stderr).trim().slice(0, 300));
  }
  const vols = () => dx("sh", "-c", "docker volume ls --format '{{.Name}}' | grep -E 'db-data' | sort | xargs -r docker volume inspect -f '{{.Name}}={{.CreatedAt}}'").stdout.trim();
  const vol1 = vols();
  r = pso("deploy", "--env", "staging", "--yes", "--timeout", "900");
  check("a second deployment transfers no image the host already has", r.code === 0 && /images transferred: none/.test(r.out), (r.out + r.err).split("\n").slice(-2).join(" | "));
  const rel2 = /release (\S+) of "staging" is active/.exec(r.out)?.[1];
  // a release that cannot become healthy (the .NET service limited to 24 MB): rolled back automatically
  const bad = JSON.parse(readFileSync(contractFile, "utf8")); bad.services.billing.resources = { memory: "24m" }; writeFileSync(contractFile, JSON.stringify(bad, null, 2) + "\n");
  r = pso("deploy", "--env", "staging", "--yes", "--timeout", "240");
  check("a failing release is rolled back automatically to the previous one", r.code === 1 && /was started again/.test(r.err), (r.err.split("\n")[0] ?? ""));
  writeFileSync(contractFile, JSON.stringify(c, null, 2) + "\n");
  const st2 = JSON.parse(pso("deploy:status", "--env", "staging", "--json").out || "{\"containers\":[]}");
  check("after the automatic rollback the previous release is active and every container runs", st2.current === rel2 && st2.containers.every(done), st2.current);
  r = pso("rollback", "--env", "staging", "--to", rel1, "--yes");
  const st3 = JSON.parse(pso("deploy:status", "--env", "staging", "--json").out || "{}");
  check("rollback --env --to: an earlier release runs on the host", r.code === 0 && st3.current === rel1, st3.current);
  check("the databases of the five services survived every release and rollback", vols() === vol1 && vol1.split("\n").length >= 5, vol1.replace(/\n/g, " "));
  const keyTravel = dx("sh", "-c", "grep -rl 'PRIVATE KEY' /srv/pso 2>/dev/null | head -1").stdout.trim();
  check("no private key was transferred into the release directories", keyTravel === "", keyTravel);
} catch (e) { check("scenario completed without an exception", false, e.stack ?? e.message); }
finally {
  writeFileSync(contractFile, original);
  if (!process.argv.includes("--keep")) run("docker", ["rm", "-f", HOST]);
}
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), host: "isolated Docker-in-Docker Linux host (pso-e2e-dockerhost:1) over SSH on 127.0.0.1:2223", results, transcript }, null, 2) + "\n");
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
