import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createServer } from "node:https";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Cloud, clientCertificateProbe, KubernetesProvider, LocalStore, MemoryCredentialProvider, rbacManifests, renderRelease, validateDeployment, type DeploymentDecl, type KubeRunner } from "@pso/deploy";
import { createDevCertificate, orchestratorIsolation, type WorkspaceConfig } from "@pso/core";
import { checkDescriptor } from "../src/deploy-templates.ts";
import { setCloudFactory, setInput, defaultInput } from "../src/commands-cloud.ts";
import { BASE_IMAGE, KindCluster, must, reuse, sh, skipReason } from "./kind.ts";
import { pso } from "./helpers.ts";
import { withOrchestratorLiveness } from "../src/commands-kubernetes.ts";

/**
 * The Kubernetes connection provider against a REAL cluster: kind (Kubernetes in Docker) with a pinned node image, a local registry the cluster
 * pulls from by digest, an RBAC-limited ServiceAccount as the deployer and the cluster administrator as the person who manages trust.
 *
 * Needs Docker and a kind binary: set PSO_KIND_BIN to its path (kind v0.33.0 was used). Without them the cluster test is skipped, with the reason.
 * The cluster, the registry container and the kubeconfig files are created for the run and deleted afterwards; the user's own kubeconfig
 * (~/.kube/config) is never read or written: every kubeconfig used here is a temporary file.
 * To iterate faster, PSO_K8S_E2E_REUSE="<kubeconfig>|<context>|<registry host:port>" uses an existing disposable cluster instead (a fresh namespace is still created and removed).
 */
const APP = `import { createServer } from "node:http";
const port = Number(process.env.PORT ?? 8080), version = process.env.APP_VERSION ?? "dev";
if (process.env.APP_BROKEN === "1") { console.error("broken build: exiting"); process.exit(1); }
createServer((req, res) => {
  if (req.url === "/health/ready") { res.writeHead(200); res.end("ok"); return; }
  res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ service: process.env.SERVICE_NAME, version, hasSecret: !!process.env.DB_PASSWORD }));
}).listen(port, "0.0.0.0", () => console.log("listening on " + port + " version " + version));
process.on("SIGTERM", () => process.exit(0));
`;
function buildImages(registry: string, dir: string): Record<"v1" | "v2" | "v3", string> {
  const base = must(sh("docker", ["image", "inspect", "--format", "{{index .RepoDigests 0}}", BASE_IMAGE]), "base image digest (docker pull node:24-alpine)").trim();
  writeFileSync(join(dir, "server.mjs"), APP);
  writeFileSync(join(dir, "Dockerfile"), `FROM ${base}\nARG APP_VERSION=dev\nARG APP_BROKEN=0\nENV APP_VERSION=$APP_VERSION APP_BROKEN=$APP_BROKEN\nWORKDIR /app\nCOPY server.mjs .\nUSER 1000\nCMD ["node", "server.mjs"]\n`);
  const out: Record<string, string> = {};
  for (const [v, broken] of [["v1", "0"], ["v2", "0"], ["v3", "1"]] as const) {
    const tag = `${registry}/pso-e2e/app:${v}`;
    must(sh("docker", ["build", "-q", "-t", tag, "--build-arg", `APP_VERSION=${v}`, "--build-arg", `APP_BROKEN=${broken}`, dir]), `docker build ${v}`);
    let pushed = sh("docker", ["push", tag]); for (let i = 0; i < 3 && pushed.status !== 0; i++) { spawnSync(process.execPath, ["-e", "setTimeout(()=>{},3000)"]); pushed = sh("docker", ["push", tag]); }
    const push = must(pushed, `docker push ${v}`);
    out[v] = `${registry}/pso-e2e/app@${/digest: (sha256:[0-9a-f]{64})/.exec(push)![1]}`;
  }
  return out as Record<"v1" | "v2" | "v3", string>;
}

const decl = (connection: string, extra: Partial<DeploymentDecl> = {}): DeploymentDecl => ({
  name: "shop", environment: "production", connection: { provider: "kubernetes", credentials: connection }, source: { provider: "artifact", path: "deploy/production.images.json" },
  services: [
    { name: "orchestrator", runtime: "node", port: 8080, instances: 1, route: { path: "/" }, dependsOn: ["catalog"], env: { SERVICE_NAME: "orchestrator" }, secrets: { DB_PASSWORD: "shop-db-password" }, health: { readyPath: "/health/ready", timeoutSeconds: 90 }, shutdownGraceSeconds: 10 },
    { name: "catalog", runtime: "node", port: 8081, instances: 1, env: { SERVICE_NAME: "catalog" }, health: { readyPath: "/health/ready", timeoutSeconds: 90 }, shutdownGraceSeconds: 10 },
  ],
  strategy: { type: "rolling", autoRollback: true, retention: { keep: 5 } }, ...extra,
} as DeploymentDecl);
/** Block-style YAML for plain data (enough for checkDescriptor, which reads descriptor text). */
const toYaml = (v: unknown, ind = ""): string => {
  const scalar = (x: unknown): string => (typeof x === "string" && (!/^[A-Za-z0-9_./@:-]+$/.test(x) || /^(true|false|null|[0-9.]+)$/.test(x)) ? JSON.stringify(x) : String(x));
  const flat = (x: unknown): x is unknown[] => Array.isArray(x) && x.every((y) => y === null || typeof y !== "object");
  if (Array.isArray(v)) return v.map((x) => `${ind}- ${x !== null && typeof x === "object" ? toYaml(x, ind + "  ").trimStart() : `${scalar(x)}\n`}`).join("");
  if (v !== null && typeof v === "object") return Object.entries(v).map(([k, x]) => {
    if (x === null || typeof x !== "object") return `${ind}${k}: ${scalar(x)}\n`;
    if (flat(x)) return `${ind}${k}: [${x.map(scalar).join(", ")}]\n`;
    return Object.keys(x).length ? `${ind}${k}:\n${toYaml(x, ind + "  ")}` : `${ind}${k}: {}\n`;
  }).join("");
  return `${ind}${scalar(v)}\n`;
};
const declFile = (d: DeploymentDecl): string => `import { defineDeployment } from "@pso/deploy";\nexport default defineDeployment(${JSON.stringify(d, null, 2)});\n`;

test("Kubernetes declarations: what maps is validated, what does not map is an explicit error", () => {
  assert.deepEqual(validateDeployment(decl("prod")).filter((x) => x.level === "error"), []);
  const errs = (d: unknown) => validateDeployment(d).filter((x) => x.level === "error").map((x) => `${x.path} ${x.message}`).join("\n");
  const base = decl("prod");
  assert.match(errs({ ...base, strategy: { type: "blue-green", proxy: "nginx" } }), /blue-green and static are not implemented for Kubernetes/);
  assert.match(errs({ ...base, proxy: { nginx: { domains: ["shop.example.com"] } } }), /nginx is not managed on Kubernetes/);
  assert.match(errs({ ...base, runtime: { supervisor: "systemd" } }), /systemd/);
  assert.match(errs({ ...base, pipeline: "production" }), /pipelines run on the PSO agent/);
  assert.match(errs({ ...base, source: { provider: "git", url: "https://git.example.com/shop.git", branch: "main" } }), /file of image references by digest/);
  assert.match(errs({ ...base, services: [{ ...base.services![0]!, start: ["node", "x.js"] }, base.services![1]] }), /start does not apply on Kubernetes/);
  assert.match(errs({ ...base, strategy: { type: "recreate" } }), /downtimeAcknowledged/);
  assert.match(errs({ ...base, connection: { provider: "aws", credentials: "x" } }), /"ssh" .* or "kubernetes"/);
});

test("rendered objects keep the hardened posture of `pso deploy:init --target kubernetes` and never include a namespace", () => {
  const imgs = { orchestrator: `r.example/shop/o@sha256:${"a".repeat(64)}`, catalog: `r.example/shop/c@sha256:${"b".repeat(64)}` };
  const objs = renderRelease(decl("prod"), imgs, { release: "s1-x", sequence: 1, signerKeyId: "k", manifestSha256: "m", highestSequence: 1, knownGood: [] }, "shop");
  assert.ok(objs.every((o) => o.metadata.labels?.["app.kubernetes.io/managed-by"] === "pso" && o.metadata.namespace === "shop" && o.kind !== "Namespace"));
  const dep = objs.find((o) => o.kind === "Deployment" && o.metadata.name === "orchestrator") as any;
  const c = dep.spec.template.spec.containers[0];
  assert.equal(dep.spec.template.spec.automountServiceAccountToken, false); assert.equal(dep.spec.template.spec.securityContext.runAsNonRoot, true);
  assert.equal(c.securityContext.readOnlyRootFilesystem, true); assert.deepEqual(c.securityContext.capabilities.drop, ["ALL"]); assert.equal(c.image, imgs.orchestrator);
  assert.deepEqual(c.env.find((e: any) => e.name === "DB_PASSWORD"), { name: "DB_PASSWORD", valueFrom: { secretKeyRef: { name: "pso-secret-shop-db-password", key: "value" } } });
  const grace = decl("prod").services!.find((s) => s.name === "orchestrator")!.shutdownGraceSeconds ?? 30;
  assert.deepEqual(c.lifecycle, { preStop: { exec: { command: ["sleep", "5"] } } }); assert.equal(dep.spec.template.spec.terminationGracePeriodSeconds, grace + 5, "the application keeps its own time");
  assert.deepEqual(dep.spec.strategy, { type: "RollingUpdate", rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } });
  // the same static policy `pso deploy:validate` applies to the descriptors `pso deploy:init` generates
  for (const o of objs.filter((x) => x.kind === "Deployment")) { const f = checkDescriptor("kubernetes", `${o.metadata.name}.yaml`, toYaml(o)); assert.deepEqual(f, [], JSON.stringify(f)); }
  const weakened = JSON.parse(JSON.stringify(dep)); weakened.spec.template.spec.containers[0].securityContext.readOnlyRootFilesystem = false;
  assert.ok(checkDescriptor("kubernetes", "weakened.yaml", toYaml(weakened)).some((f) => f.rule === "read-only-rootfs"), "the policy check really reads the rendered text");
  const rbac = rbacManifests("shop"); assert.doesNotMatch(rbac, /kind: ClusterRole|kind: Namespace|"\*"/); assert.match(rbac, /resourceNames: \["pso-trust"\]/);
});

test("an HTTPS service: the probes use HTTPS and its certificate arrives as files, for that service only", () => {
  const imgs = { orchestrator: `r.example/shop/o@sha256:${"a".repeat(64)}`, catalog: `r.example/shop/c@sha256:${"b".repeat(64)}` }, meta = { release: "s1-x", sequence: 1, signerKeyId: "k", manifestSha256: "m", highestSequence: 1, knownGood: [] };
  const plain = decl("prod"), [orchestrator, catalog] = plain.services!;
  const files = { "/run/pso/tls/tls.key": "catalog-tls-key", "/run/pso/tls/tls.crt": "catalog-tls-crt", "/run/pso/ca.crt": "shop-ca" };
  const https = decl("prod", { services: [orchestrator!, { ...catalog!, runtime: "java", files, health: { ...catalog!.health, scheme: "https" } }] });
  assert.deepEqual(validateDeployment(https).filter((x) => x.level === "error"), []);
  const pod = (d: DeploymentDecl, name: string) => (renderRelease(d, imgs, meta, "shop").find((o) => o.kind === "Deployment" && o.metadata.name === name) as any).spec.template.spec;
  const spec = pod(https, "catalog"), c = spec.containers[0];
  assert.equal(c.readinessProbe.httpGet.scheme, "HTTPS"); assert.equal(c.livenessProbe.httpGet.scheme, "HTTPS"); assert.equal(spec.securityContext.fsGroup, 10001);
  assert.deepEqual(c.volumeMounts.at(-1), { name: "files", mountPath: "/run/pso", readOnly: true });
  assert.deepEqual(spec.volumes.at(-1), { name: "files", projected: { defaultMode: 0o440, sources: [["shop-ca", "ca.crt"], ["catalog-tls-crt", "tls/tls.crt"], ["catalog-tls-key", "tls/tls.key"]].map(([n, path]) => ({ secret: { name: `pso-secret-${n}`, items: [{ key: "value", path }] } })) } });
  assert.deepEqual(checkDescriptor("kubernetes", "catalog.yaml", toYaml(renderRelease(https, imgs, meta, "shop").find((o) => o.kind === "Deployment" && o.metadata.name === "catalog"))), []);
  assert.deepEqual(pod(https, "orchestrator"), pod(plain, "orchestrator"), "nothing changes for a service that declares neither");
  assert.ok(!JSON.stringify(pod(plain, "catalog")).match(/scheme|fsGroup|projected/));

  const errs = (extra: object) => validateDeployment(decl("prod", { services: [orchestrator!, { ...catalog!, ...extra } as never] })).filter((x) => x.level === "error").map((x) => `${x.path} ${x.message}`).join("\n");
  // the variable with the path of the key is accepted only as the path of a file the same service declares
  const key = "SERVER_SSL_CERTIFICATE_PRIVATE_KEY";
  for (const v of ["file:/run/pso/tls/tls.key", "/run/pso/tls/tls.key"]) assert.equal(errs({ files, env: { [key]: v } }), "");
  for (const extra of [{ env: { [key]: "file:/run/pso/tls/tls.key" } }, { files, env: { [key]: "file:/run/pso/other.key" } }, { files, env: { [key]: "s3cret-value" } }, { files, env: { DB_PASSWORD: "x /run/pso/tls/tls.key" } }]) assert.match(errs(extra), /holds a literal/, JSON.stringify(extra));
  assert.equal(errs({ files: { "/run/pso/db_password": "shop-db-password" } }), "");
  assert.match(errs({ health: { scheme: "ftp" } }), /health\.scheme/);
  for (const path of ["/app/ca.crt", "/run/pso", "/run/pso/../../etc/passwd", "/run/pso/tls/", "/run/pso/.hidden", "run/pso/x"]) assert.match(errs({ files: { [path]: "x" } }), /is not a file under \/run\/pso\//, path);
  assert.match(errs({ files: { "/run/pso/tls": "a", "/run/pso/tls/ca.crt": "b" } }), /also the directory of another file/);
  assert.match(errs({ files: { "/run/pso/k": "-----BEGIN CERTIFICATE-----" } }), /never the content/); assert.match(errs({ files: ["x"] }), /files is an object/);
  assert.match(errs({ files: { "/run/pso/a": "shop.ca", "/run/pso/b": "shop-ca" } }), /map to the same Kubernetes Secret/);
  const ssh = validateDeployment({ name: "shop", environment: "production", connection: { provider: "ssh", credentials: "vps" }, source: { provider: "artifact", path: "x.tgz" }, service: { name: "app", runtime: "node", start: ["node", "x.js"], files: { "/run/pso/a": "b" }, health: { scheme: "https" } }, strategy: { type: "recreate", downtimeAcknowledged: true } });
  assert.equal(ssh.filter((x) => x.code === "PSO-DEC-K8S-ONLY").length, 2, "never ignored on a server");
});

test("a service that requires a client certificate: the probes run in its container and present one", async () => {
  const imgs = { orchestrator: `r.example/shop/o@sha256:${"a".repeat(64)}`, catalog: `r.example/shop/c@sha256:${"b".repeat(64)}` }, meta = { release: "s1-x", sequence: 1, signerKeyId: "k", manifestSha256: "m", highestSequence: 1, knownGood: [] };
  const [orchestrator, catalog] = decl("prod").services!, T = "/run/pso/tls", cc = { cert: `${T}/tls.crt`, key: `${T}/tls.key`, ca: `${T}/ca.crt` };
  const files = { [cc.key]: "catalog-tls-key", [cc.cert]: "catalog-tls-crt", [cc.ca]: "shop-ca" };
  const make = (health: object, extra: object = {}) => decl("prod", { services: [orchestrator!, { ...catalog!, runtime: "java", files, ...extra, health: { ...catalog!.health, ...health } } as never] });
  const errs = (health: object, extra?: object) => validateDeployment(make(health, extra)).filter((x) => x.level === "error").map((x) => `${x.path} ${x.message}`).join("\n");
  assert.equal(errs({ scheme: "https", clientCertificate: cc }), "");
  const out = renderRelease(make({ scheme: "https", clientCertificate: cc }), imgs, meta, "shop"), dep = (name: string) => out.find((o) => o.kind === "Deployment" && o.metadata.name === name) as any;
  const c = dep("catalog").spec.template.spec.containers[0], port = catalog!.port;
  assert.equal(c.readinessProbe.httpGet, undefined); assert.equal(c.readinessProbe.timeoutSeconds, 5); assert.equal(c.livenessProbe.exec.command[0], "curl");
  assert.deepEqual(c.readinessProbe.exec.command.slice(-9), ["--cacert", cc.ca, "--cert", cc.cert, "--key", cc.key, "--resolve", `catalog:${port}:127.0.0.1`, `https://catalog:${port}${catalog!.health!.readyPath ?? catalog!.health!.path}`]);
  assert.ok(dep("orchestrator").spec.template.spec.containers[0].readinessProbe.httpGet, "the other services keep the probe of the kubelet");
  assert.deepEqual(checkDescriptor("kubernetes", "catalog.yaml", toYaml(dep("catalog"))), []);
  assert.match(errs({ clientCertificate: cc }), /needs health\.scheme "https"/); assert.match(errs({ scheme: "https", clientCertificate: { cert: cc.cert, key: cc.key } }), /clientCertificate is \{ cert, key, ca \}/);
  assert.match(errs({ scheme: "https", clientCertificate: { ...cc, key: "/run/pso/other.key" } }), /clientCertificate\.key "\/run\/pso\/other\.key" is not one of the files/);
  const ssh = validateDeployment({ name: "shop", environment: "production", connection: { provider: "ssh", credentials: "vps" }, source: { provider: "artifact", path: "x.tgz" }, service: { name: "app", runtime: "node", start: ["node", "x.js"], health: { clientCertificate: cc } }, strategy: { type: "recreate", downtimeAcknowledged: true } });
  assert.ok(ssh.some((x) => x.code === "PSO-DEC-K8S-ONLY" && x.path.endsWith("health.clientCertificate")), "never ignored on a server");

  // the Node.js probe against a real server that refuses a connection without a certificate (the curl one runs in the cluster test)
  const dir = mkdtempSync(join(tmpdir(), "pso-probe-")), later = new Date(Date.now() + 864e5), ca = createDevCertificate({ commonName: "test CA", ca: true, notAfter: later } as never), other = createDevCertificate({ commonName: "other CA", ca: true, notAfter: later } as never);
  const leaf = (names: string[], issuer = ca) => createDevCertificate({ commonName: names[0]!, names, issuer, client: true, notAfter: later } as never), put = (n: string, v: string) => { writeFileSync(join(dir, n), v); return join(dir, n); };
  const mine = leaf(["gateway"]), stranger = leaf(["gateway"], other), server = createServer({ cert: mine.certPem, key: mine.keyPem, ca: ca.certPem, requestCert: true, rejectUnauthorized: true }, (q, r) => { r.statusCode = q.url === "/health/ready" ? 200 : 503; r.end(); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  try {
    const good = { ca: put("ca.crt", ca.certPem), cert: put("c.crt", mine.certPem), key: put("c.key", mine.keyPem) };
    const probe = (path: string, name = "gateway", cert: object = {}) => new Promise<{ code: number; err: string }>((done) => { const [bin, ...args] = clientCertificateProbe({ name, runtime: "node", port: (server.address() as { port: number }).port, health: { clientCertificate: { ...good, ...cert } } } as never, path); assert.equal(bin, "node"); execFile(process.execPath, args, (e, _o, err) => done({ code: e ? Number(e.code) : 0, err })); });
    assert.deepEqual(await probe("/health/ready"), { code: 0, err: "" }); assert.deepEqual(await probe("/down"), { code: 1, err: "status 503\n" });
    assert.equal((await probe("/health/ready", "catalog")).code, 1, "the certificate has another name");
    assert.equal((await probe("/health/ready", "gateway", { cert: put("s.crt", stranger.certPem), key: put("s.key", stranger.keyPem) })).code, 1, "a certificate of another authority is refused");
  } finally { server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("files from a Secret of another tool (cert-manager): declared by name and key, checked in the plan, mounted read-only", () => {
  const imgs = { orchestrator: `r.example/shop/o@sha256:${"a".repeat(64)}`, catalog: `r.example/shop/c@sha256:${"b".repeat(64)}` }, meta = { release: "s1-x", sequence: 1, signerKeyId: "k", manifestSha256: "m", highestSequence: 1, knownGood: [] };
  const [orchestrator, catalog] = decl("prod").services!, make = (files: object, extra: object = {}) => decl("prod", { services: [orchestrator!, { ...catalog!, ...extra, files } as never] });
  const errs = (files: object, extra?: object) => validateDeployment(make(files, extra)).filter((x) => x.level === "error").map((x) => `${x.path} ${x.message}`).join("\n");
  const T = "/run/pso/tls", files = { [`${T}/tls.crt`]: { secret: "catalog-tls", key: "tls.crt" }, [`${T}/tls.key`]: { secret: "catalog-tls", key: "tls.key" }, [`${T}/ca.crt`]: "shop-ca" };
  assert.equal(errs(files), ""); assert.equal(errs(files, { env: { SERVER_SSL_CERTIFICATE_PRIVATE_KEY: `file:${T}/tls.key` } }), "", "the variable holds the path of a declared file");
  const dep = renderRelease(make(files), imgs, meta, "shop").find((o) => o.kind === "Deployment" && o.metadata.name === "catalog") as any;
  assert.deepEqual(dep.spec.template.spec.volumes.at(-1).projected, { defaultMode: 0o440, sources: [["pso-secret-shop-ca", "value", "tls/ca.crt"], ["catalog-tls", "tls.crt", "tls/tls.crt"], ["catalog-tls", "tls.key", "tls/tls.key"]].map(([name, key, path]) => ({ secret: { name, items: [{ key, path }] } })) });
  for (const [bad, why] of [[{ secret: "catalog-tls" }, /is \{ secret/], [{ secret: "catalog-tls", key: "tls.crt", optional: true }, /is \{ secret/], [{ secret: "Catalog_TLS", key: "tls.crt" }, /name of a Kubernetes Secret/], [{ secret: "a", key: "../x" }, /name of a Kubernetes Secret/],
    [{ secret: "a", key: "-----BEGIN PRIVATE KEY-----" }, /never the content|looks like a credential/], [{ secret: "pso-secret-shop-ca", key: "value" }, /belongs to PSO/]] as const) assert.match(errs({ [`${T}/x`]: bad }), why, JSON.stringify(bad));
  assert.match(validateDeployment({ name: "shop", environment: "production", connection: { provider: "ssh", credentials: "vps" }, source: { provider: "artifact", path: "x.tgz" }, service: { name: "app", runtime: "node", start: ["node", "x.js"], files }, strategy: { type: "recreate", downtimeAcknowledged: true } } as never).map((x) => x.code).join(), /PSO-DEC-K8S-ONLY/);
});

test("the liveness of an orchestrator of the workspace does not depend on Redis; every other declaration is left as it is", async () => {
  const base = mkdtempSync(join(tmpdir(), "pso-k8s-live-")), root = join(base, "shop");
  try {
    for (const [cwd, ...argv] of [[base, "create", "workspace", "shop"], [root, "create", "orchestrator", "orchestrator"]] as string[][]) { const r = await pso(cwd!, ...argv); assert.equal(r.code, 0, r.out + r.err); }
    const health = (h: object | undefined, name = "orchestrator") => { const d = { ...decl("prod"), services: [{ ...decl("prod").services![0]!, name, health: h }] } as DeploymentDecl; return withOrchestratorLiveness(root, d).services![0]!.health; };
    assert.deepEqual(health({ readyPath: "/health/ready", timeoutSeconds: 90 }), { path: "/health/live", readyPath: "/health/ready", timeoutSeconds: 90 });
    assert.deepEqual(health(undefined), { path: "/health/live", readyPath: "/health/ready" });
    assert.deepEqual(health({ path: "/up", readyPath: "/health/ready" }), { path: "/up", readyPath: "/health/ready" }, "a declared path wins");
    assert.deepEqual(health({ readyPath: "/ok" }), { readyPath: "/ok" }, "its own readiness path");
    assert.deepEqual(health({ readyPath: "/health/ready" }, "catalog"), { readyPath: "/health/ready" }, "not an orchestrator of the workspace");
    const d = decl("prod"); assert.equal(withOrchestratorLiveness(base, d), d, "no workspace");
    const probes = (x: DeploymentDecl, name: string) => { const c = (renderRelease(x, Object.fromEntries(x.services!.map((s) => [s.name, "r/a@sha256:" + "a".repeat(64)])), { release: "s1-x", sequence: 1, signerKeyId: "k", manifestSha256: "m", highestSequence: 1, knownGood: [] }, "shop").find((o) => o.kind === "Deployment" && o.metadata.name === name) as any).spec.template.spec.containers[0]; return [c.readinessProbe.httpGet.path, c.livenessProbe.httpGet.path]; };
    const all = withOrchestratorLiveness(root, d);
    assert.deepEqual([probes(all, "orchestrator"), probes(all, "catalog")], [["/health/ready", "/health/live"], ["/health/ready", "/health/ready"]]);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("release:logs reads every pod of a service, except one that is still being stopped", () => {
  const pod = (name: string, at: string, ready: string, extra: object = {}) => ({ metadata: { name, creationTimestamp: at, ...extra }, status: { conditions: [{ type: "Ready", status: ready }] } });
  const read = (items: object[] | null, gone = "", log?: string): { from: string[]; text: string } => {
    const from: string[] = [];
    const run: KubeRunner = (args) => {
      const a = args.join(" ");
      if (/\blogs\b/.test(a)) { const t = args.find((x) => /^(pod|deployment)\//.test(x))!; from.push(t); assert.ok(!a.includes("--limit-bytes"), "kubectl's limit keeps the oldest lines"); return t === gone ? { status: 1, stdout: "", stderr: "pods not found" } : { status: 0, stdout: log ?? `line of ${t}\n`, stderr: "" }; }
      if (/ deployments?\b/.test(" " + a)) return { status: 0, stdout: JSON.stringify({ items: ["catalog", "orders"].map((name) => ({ kind: "Deployment", metadata: { name, labels: { "app.kubernetes.io/managed-by": "pso", "app.kubernetes.io/part-of": "shop" } } })) }), stderr: "" };
      return items ? { status: 0, stdout: JSON.stringify({ items }), stderr: "" } : { status: 1, stdout: "", stderr: "pods is forbidden" };
    };
    return { text: new KubernetesProvider({ context: "c", namespace: "n" } as never, run).logs("shop", "catalog", 5000).text, from };
  };
  const old = pod("old", "2026-01-01T00:00:00Z", "True", { deletionTimestamp: "2026-01-02T00:00:00Z" }), a = pod("a", "2026-01-02T00:00:00Z", "True"), b = pod("b", "2026-01-02T00:00:00Z", "True"), broken = pod("broken", "2026-01-03T00:00:00Z", "False", { annotations: { "pso.devmboo.github.io/release": "s3-x" } });
  const all = read([old, broken, b, a]);
  assert.deepEqual(all.from, ["pod/a", "pod/b", "pod/broken"], "ready first, then the others, never the one being stopped");
  assert.equal(all.text, "## catalog\n### a (ready)\nline of pod/a\n### b (ready)\nline of pod/b\n### broken (not ready, release s3-x)\nline of pod/broken");
  // over the limit, the newest lines stay, whole, for each pod; a secret is masked before the cut, so the cut cannot split it
  const lines = Array.from({ length: 500 }, (_, i) => `${i} ação password=hunter2-${i}`), long = read([a, b], "", lines.join("\n") + "\n").text.split(/^### .*\n/m).slice(1);
  assert.equal(long.length, 2);
  for (const s of long) { const got = s.trimEnd().split("\n"); assert.match(got[0]!, /^\(older lines left out: over 5000 bytes/); assert.match(got.at(-1)!, /^499 ação/); assert.match(got[1]!, /^\d+ ação/); assert.ok(got.length > 100 && Buffer.byteLength(got.slice(1).join("\n")) <= 5000); assert.ok(!s.includes("hunter2")); }
  const single = read([a], "", "é".repeat(4000) + "END").text; assert.match(single, /éEND$/); assert.ok(!single.includes("\ufffd") && Buffer.byteLength(single) < 5200);
  assert.match(read([a, b], "pod/a").text, /### a \(ready\)\n\(no logs: pods not found\)\n### b \(ready\)\nline of pod\/b/, "a pod that disappears does not hide the others");
  assert.deepEqual(read([old]).from, ["deployment/catalog"]);
  assert.match(read(null).text, /### one pod only: the pods could not be listed \(pods is forbidden\)\nline of deployment\/catalog/);
});

test("a failed rollout keeps the log of the pod: the container that stopped, or a pod that runs and never becomes ready", async () => {
  const stack = ["Error: broken", ...Array.from({ length: 40 }, (_, i) => `    at step${i} (/app/dist/main.js:${i})`), "password=hunter2"].join("\n");
  const wait = async (status: object, logs: (args: string[]) => string | null) => {
    const asked: string[] = [];
    const run: KubeRunner = (args) => {
      const a = args.join(" "), json = (o: object) => ({ status: 0, stdout: JSON.stringify(o), stderr: "" });
      if (args[0] === "logs") { asked.push(a); const t = logs(args); return t === null ? { status: 1, stdout: "", stderr: "not found" } : { status: 0, stdout: t, stderr: "" }; }
      if (/\bpods\b/.test(a)) return json({ items: [{ metadata: { name: "ok" }, status: { containerStatuses: [{ name: "catalog", ready: true, restartCount: 0 }] } }, { metadata: { name: "p1" }, status: { containerStatuses: [{ name: "catalog", ready: false, ...status }] } }] });
      const meta = { name: "catalog", uid: "u", annotations: { "deployment.kubernetes.io/revision": "3" }, labels: { "pod-template-hash": "h" }, ownerReferences: [{ uid: "u" }] };
      return /replicasets?\b/i.test(a) ? json({ items: [{ kind: "ReplicaSet", metadata: meta }] }) : json({ kind: "Deployment", metadata: meta, spec: { replicas: 2 }, status: { updatedReplicas: 2, availableReplicas: 1, replicas: 2 } });
    };
    return { asked, r: await new KubernetesProvider({ context: "c", namespace: "n" } as never, run).waitRollout("catalog", -1) };
  };
  const crashed = await wait({ restartCount: 2, state: { waiting: { reason: "CrashLoopBackOff" } } }, () => stack);
  assert.deepEqual([crashed.r.ok, crashed.r.detail], [false, "pod p1 cannot start: CrashLoopBackOff (2 restart(s))"]);
  assert.equal(crashed.r.log!.previous, true); assert.match(crashed.asked[0]!, /pod\/p1 .*--previous/);
  assert.match(crashed.r.log!.text, /^Error: broken\n {4}at step0 [\s\S]*at step39 /); assert.ok(!crashed.r.log!.text.includes("hunter2"));
  const gone = await wait({ restartCount: 2, state: { waiting: { reason: "CrashLoopBackOff" } } }, (a) => (a.includes("--previous") ? null : "now")); assert.deepEqual([gone.r.log!.previous, gone.r.log!.text], [false, "now"]);
  const waiting = await wait({ restartCount: 0, state: { running: {} } }, () => "waiting for the database\n");
  assert.match(waiting.r.detail, /^not ready after/); assert.deepEqual(waiting.r.log, { pod: "p1", container: "catalog", previous: false, text: "waiting for the database" });
  const image = await wait({ restartCount: 0, state: { waiting: { reason: "ImagePullBackOff" } } }, () => null); assert.match(image.r.detail, /ImagePullBackOff/); assert.equal(image.r.log, undefined);
});

const skip = skipReason();
test("Kubernetes provider against a real kind cluster: RBAC-limited deployer, signed releases, plan diff, rollout, failure, rollback", { skip, timeout: 45 * 60_000 }, async () => {
  const userKube = join(homedir(), ".kube", "config"); const userKubeBefore = existsSync(userKube) ? statSync(userKube).mtimeMs : null;
  const k = new KindCluster(); const ns = `pso-e2e-${k.id}`; const outputs: string[] = [];
  const run = async (...argv: string[]) => { const r = await pso(project, ...argv); outputs.push(`$ pso ${argv.join(" ")}   (exit ${r.code})`, r.out, r.err); return r; };
  const project = mkdtempSync(join(tmpdir(), "pso-k8s-proj-")); mkdirSync(join(project, "deploy"));
  const SECRET = "Db-Pa55word-" + Math.random().toString(36).slice(2, 12);
  try {
    await k.start();
    const images = buildImages(k.registryHost, mkdtempSync(join(tmpdir(), "pso-k8s-img-")));
    // ---------------------------------------------------------------- the administrator's side (cluster-admin of the kind cluster)
    k.kubectl(["create", "namespace", ns]);
    k.kubectl(["-n", ns, "create", "serviceaccount", "pso-deployer"]); k.kubectl(["-n", ns, "create", "serviceaccount", "pso-nobody"]);
    k.kubectl(["apply", "-f", "-"], rbacManifests(ns, { kind: "ServiceAccount", name: "pso-deployer" }));
    // an object PSO did not create, which it must never touch, and one that collides with a service name
    k.kubectl(["-n", ns, "create", "deployment", "legacy", `--image=${images.v1}`]);
    k.kubectl(["-n", ns, "create", "service", "clusterip", "catalog", "--tcp=8081:8081"]);
    const legacySpec = (): string => { const d = JSON.parse(k.kubectl(["-n", ns, "get", "deployment", "legacy", "--show-managed-fields", "-o", "json"])); return JSON.stringify({ generation: d.metadata.generation, labels: d.metadata.labels, spec: d.spec, managers: d.metadata.managedFields.filter((m: any) => m.subresource !== "status").map((m: any) => m.manager).sort() }); };
    const legacyBefore = legacySpec();
    const raw = JSON.parse(k.kubectl(["config", "view", "--raw", "--minify", "-o", "json"]));
    const kubeconfigFor = (sa: string): string => {
      const token = k.kubectl(["-n", ns, "create", "token", sa, "--duration=2h"]).trim();
      const file = join(k.dir, `${sa}.kubeconfig`);
      writeFileSync(file, JSON.stringify({ apiVersion: "v1", kind: "Config", clusters: [{ name: "kind", cluster: raw.clusters[0].cluster }], users: [{ name: sa, user: { token } }], contexts: [{ name: sa, context: { cluster: "kind", user: sa, namespace: ns } }], "current-context": sa }));
      return file;
    };
    const deployerKube = kubeconfigFor("pso-deployer"); const nobodyKube = kubeconfigFor("pso-nobody");
    const asDeployer = (args: string[]) => sh("kubectl", ["--kubeconfig", deployerKube, "--context", "pso-deployer", ...args]);
    assert.equal(asDeployer(["auth", "can-i", "create", "namespaces"]).stdout.trim(), "no", "the deployer cannot create namespaces");
    assert.equal(asDeployer(["auth", "can-i", "create", "deployments", "-n", "kube-system"]).stdout.trim(), "no", "nor deploy into another namespace");
    assert.equal(asDeployer(["auth", "can-i", "patch", "configmaps/pso-trust", "-n", ns]).stdout.trim(), "no", "nor change the trust store");
    assert.equal(asDeployer(["auth", "can-i", "patch", "deployments.apps", "-n", ns]).stdout.trim(), "yes");

    // two machines: the deployer's (CI) and the administrator's, each with its own PSO state and its own "prod" connection
    const deployer = new Cloud({ store: new LocalStore(mkdtempSync(join(tmpdir(), "pso-k8s-dep-"))), creds: new MemoryCredentialProvider() });
    const admin = new Cloud({ store: new LocalStore(mkdtempSync(join(tmpdir(), "pso-k8s-adm-"))), creds: new MemoryCredentialProvider() });
    setInput({ ...defaultInput, interactive: false, secret: async () => SECRET, confirm: async () => false });
    setCloudFactory(() => admin);
    assert.equal((await run("connection:add", "prod", "--provider", "kubernetes", "--context", k.context, "--namespace", ns, "--kubeconfig", k.kubeconfig)).code, 0);
    let r = await run("connection:test", "prod"); assert.equal(r.code, 0, r.out + r.err); assert.match(r.out, /WARNING: this identity is a cluster administrator/);
    setCloudFactory(() => deployer);
    r = await run("connection:add", "prod", "--provider", "kubernetes", "--context", "pso-deployer", "--namespace", ns, "--kubeconfig", deployerKube); assert.equal(r.code, 0, r.err);
    assert.match(r.out, /no secret is stored by PSO/);
    assert.equal((await run("connection:add", "x", "--provider", "kubernetes", "--context", "c", "--namespace", ns, "--host", "h")).code, 1, "SSH options are refused for a Kubernetes connection");
    r = await run("connection:test", "prod"); assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /OK\s+permissions\s+every permission PSO needs/); assert.match(r.out, /not a cluster administrator/); assert.match(r.out, /no trusted signer yet/);
    assert.equal((await run("connection:add", "nobody", "--provider", "kubernetes", "--context", "pso-nobody", "--namespace", ns, "--kubeconfig", nobodyKube)).code, 0);
    r = await run("connection:test", "nobody"); assert.equal(r.code, 1); assert.match(r.out, /FAIL permissions\s+missing in .*patch deployments\.apps/);
    r = await run("connection:list"); assert.match(r.out, /prod\s+kubernetes context pso-deployer namespace/);

    // declaration, images file, signer
    writeFileSync(join(project, "deploy", "production.deployment.pso.ts"), declFile(decl("prod")));
    const setImages = (v: "v1" | "v2" | "v3"): void => writeFileSync(join(project, "deploy", "production.images.json"), JSON.stringify({ images: { orchestrator: images[v], catalog: images[v] } }, null, 2));
    setImages("v1");
    assert.equal((await run("pipeline:validate", "production")).code, 0);
    r = await run("signer:generate", "release-bot"); assert.equal(r.code, 0, r.err);
    writeFileSync(join(k.dir, "release-bot.pub.pem"), deployer.signers()[0]!.publicKey);
    const sign = async (seq: number): Promise<string> => { const f = join(project, `signed-${seq}.json`); const s = await run("release:sign", "production", "--signer", "release-bot", "--sequence", String(seq), "--out", f); assert.equal(s.code, 0, s.out + s.err); return f; };
    const s1 = await sign(1);

    // the deployer cannot trust its own key: RBAC refuses (exit 4)
    r = await run("trust:add", "production", "--signer", "release-bot", "--yes"); assert.equal(r.code, 4, r.out + r.err); assert.match(r.err, /forbidden/i);
    setCloudFactory(() => admin);
    r = await run("trust:add", "production", "--public-key-file", join(k.dir, "release-bot.pub.pem"), "--name", "release-bot", "--yes"); assert.equal(r.code, 0, r.out + r.err);
    setCloudFactory(() => deployer);
    r = await run("trust:list", "production"); assert.match(r.out, /trusted\s+release-bot/);

    // ---------------------------------------------------------------- plans that must be refused
    r = await run("release:plan", "production"); assert.equal(r.code, 1); assert.match(r.out, /BLOCKED\s+the release is not authentic \(unsigned\)/);
    r = await run("release:plan", "production", "--signed", s1); assert.equal(r.code, 1);
    assert.match(r.out, /Service\/catalog already exists .* not managed by PSO/, "an unmanaged object of the same name is refused, never taken over");
    assert.match(r.out, /secret "shop-db-password" .* does not exist/);
    k.kubectl(["-n", ns, "delete", "service", "catalog"]);
    r = await run("environment:secret", "production", "shop-db-password"); assert.equal(r.code, 0, r.err); assert.match(r.out, /stored as the Kubernetes Secret pso-secret-shop-db-password/);
    r = await run("environment:secret", "production", "--list"); assert.match(r.out, /shop-db-password\s+Secret pso-secret-shop-db-password/);
    assert.equal(k.kubectl(["-n", ns, "get", "secret", "pso-secret-shop-db-password", "-o", "jsonpath={.metadata.labels.app\\.kubernetes\\.io/managed-by}"]), "pso");
    // a tampered images file no longer matches the signature
    writeFileSync(join(project, "deploy", "production.images.json"), JSON.stringify({ images: { orchestrator: images.v2, catalog: images.v1 } }));
    r = await run("release:plan", "production", "--signed", s1); assert.equal(r.code, 1); assert.match(r.out, /not authentic \(manifest-mismatch\)/);
    setImages("v1");

    // ---------------------------------------------------------------- release 1: plan, apply, rollout
    r = await run("release:plan", "production", "--signed", s1, "--json"); assert.equal(r.code, 0, r.out + r.err);
    const p1 = JSON.parse(r.out).plan; assert.equal(p1.provenance.authenticity, "verified"); assert.ok(p1.objects.some((o: any) => o.kind === "Deployment" && o.name === "orchestrator" && o.action === "create"));
    r = await run("release:deploy", "production", "--signed", s1, "--plan", p1.hash); assert.equal(r.code, 3, "--yes is required");
    r = await run("release:deploy", "production", "--signed", s1, "--plan", "0".repeat(64), "--yes"); assert.equal(r.code, 1); assert.match(r.err, /stale/);
    r = await run("release:deploy", "production", "--signed", s1, "--plan", p1.hash, "--yes"); assert.equal(r.code, 0, r.out + r.err); assert.match(r.out, /COMPLETED/);
    const managers = JSON.parse(k.kubectl(["-n", ns, "get", "deployment", "orchestrator", "--show-managed-fields", "-o", "json"])).metadata.managedFields.map((m: any) => `${m.manager}:${m.operation}`);
    assert.ok(managers.includes("pso:Apply"), `server-side apply with field manager pso (${managers.join(", ")})`);
    assert.equal(k.kubectl(["-n", ns, "exec", "deploy/orchestrator", "--", "node", "-e", "console.log(!!process.env.DB_PASSWORD && process.env.DB_PASSWORD.length)"]).trim(), String(SECRET.length), "the pod receives the secret");
    r = await run("release:status", "production"); assert.match(r.out, new RegExp(`active ${p1.release}`)); assert.match(r.out, /orchestrator\s+1\/1/);
    r = await run("release:plan", "production", "--signed", s1); assert.equal(r.code, 1); assert.match(r.out, /sequence 1 is not greater than 1/, "a replay is refused");

    // ---------------------------------------------------------------- release 2: the plan shows the field-level diff
    setImages("v2"); const s2 = await sign(2);
    r = await run("release:plan", "production", "--signed", s2); assert.equal(r.code, 0, r.out);
    assert.match(r.out, /update\s+Deployment\/catalog/); assert.match(r.out, /spec\.template\.spec\.containers\[0\]\.image: ".*v1.*|spec\.template\.spec\.containers\[0\]\.image: ".*@sha256/); assert.match(r.out, /unchanged Service\/catalog/);
    r = await run("release:deploy", "production", "--signed", s2, "--yes"); assert.equal(r.code, 0, r.out + r.err);
    const rel2 = /release (s2-[0-9a-f]+)/.exec(r.out)![1]!;

    // ---------------------------------------------------------------- release 3 is broken: the failed rollout is detected and rolled back automatically
    setImages("v3"); const s3 = await sign(3);
    const t0 = Date.now();
    r = await run("release:deploy", "production", "--signed", s3, "--yes"); assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.out, /cannot start: (CrashLoopBackOff|Error|restarting)/); assert.match(r.out, /ROLLED_BACK/); assert.match(r.out, /last lines of orchestrator-\S+ \(sanitized\):\n +\| [^\n]*broken build: exiting|from the container that stopped \(sanitized\):\n +\| [^\n]*broken build: exiting/, "the log of the failing pod is shown");
    assert.ok(Date.now() - t0 < 5 * 60_000, "a crash loop is detected before the rollout deadline");
    r = await run("release:status", "production"); assert.match(r.out, new RegExp(`active ${rel2}`));
    assert.equal(JSON.parse(k.kubectl(["-n", ns, "get", "deployment", "orchestrator", "-o", "json"])).status.readyReplicas, 1, "the old pod served throughout (maxUnavailable 0)");

    // ---------------------------------------------------------------- explicit rollback: to the previous known-good release (never the broken one), then forward again
    r = await run("release:rollback", "production"); assert.equal(r.code, 3);
    r = await run("release:rollback", "production", "--yes"); assert.equal(r.code, 0, r.out + r.err); assert.match(r.out, new RegExp(`release ${p1.release}`));
    r = await run("release:status", "production"); assert.match(r.out, new RegExp(`active ${p1.release}`));
    r = await run("release:history", "production"); assert.match(r.out, /revision/); assert.match(r.out, /s3-/);
    r = await run("release:rollback", "production", "--to", p1.release, "--yes"); assert.equal(r.code, 1); assert.match(r.err, /already active/);
    r = await run("release:rollback", "production", "--to", rel2, "--yes"); assert.equal(r.code, 0, r.out + r.err);
    r = await run("release:logs", "production", "--service", "catalog"); assert.equal(r.code, 0); assert.match(r.out, /listening on 8081 version v2/);

    // ---------------------------------------------------------------- what does not map is an explicit error
    for (const argv of [["release:approve", "production", "--plan", "a".repeat(64)], ["environment:provision", "production", "--yes"], ["agent:install", "prod", "--mode", "protected", "--environment", "production", "--yes"], ["release:nginx", "production"], ["environment:policy", "production"]]) {
      r = await run(...argv); assert.equal(r.code, 1, argv.join(" ")); assert.match(r.err, /does not apply to a Kubernetes connection/);
    }
    r = await run("environment:plan", "production"); assert.equal(r.code, 0); assert.match(r.out, /already has every permission/); assert.match(r.out, /kind: Role/);

    // ---------------------------------------------------------------- a revoked signer's releases no longer qualify, not even for rollback
    setCloudFactory(() => admin); const keyId = deployer.signers()[0]!.keyId;
    assert.equal((await run("trust:revoke", "production", keyId, "--reason", "test", "--yes")).code, 0);
    setCloudFactory(() => deployer);
    r = await run("release:rollback", "production", "--yes"); assert.equal(r.code, 1); assert.match(r.err, /does not qualify for rollback/);

    // ---------------------------------------------------------------- nothing PSO does not own was touched; no secret was printed
    assert.equal(legacySpec(), legacyBefore, "the unmanaged Deployment is untouched (same generation, spec, labels and field managers)");
    assert.doesNotMatch(legacySpec(), /"pso"/);
    const all = outputs.join("\n");
    assert.ok(!all.includes(SECRET), "the secret value is never printed");
    for (const f of [deployerKube, nobodyKube]) { const tok = JSON.parse(readFileSync(f, "utf8")).users[0].user.token as string; assert.ok(!all.includes(tok), "no token is printed"); }
    assert.equal(existsSync(userKube) ? statSync(userKube).mtimeMs : null, userKubeBefore, "the user's kubeconfig was not written");
  } finally {
    setCloudFactory(() => new Cloud()); setInput(defaultInput);
    if (process.env["PSO_K8S_E2E_TRANSCRIPT"]) writeFileSync(process.env["PSO_K8S_E2E_TRANSCRIPT"], outputs.join("\n"));
    if (reuse) k.try(["delete", "namespace", ns, "--wait=false"]);
    k.stop(); rmSync(project, { recursive: true, force: true });
  }
});

test("two orchestrators on a real cluster: the generated descriptors are accepted, and a signed release publishes both and keeps the service private", { skip, timeout: 45 * 60_000 }, async () => {
  const k = new KindCluster(); const ns = `pso-multi-${k.id}`, base = mkdtempSync(join(tmpdir(), "pso-k8s-multi-")), root = join(base, "shop");
  const ok = async (cwd: string, ...argv: string[]) => { const r = await pso(cwd, ...argv); assert.equal(r.code, 0, `${argv.join(" ")}\n${r.out}${r.err}`); return r.out; };
  try {
    await k.start();
    const img = buildImages(k.registryHost, mkdtempSync(join(tmpdir(), "pso-k8s-img-"))).v1;
    k.kubectl(["create", "namespace", ns]);
    await ok(base, "create", "workspace", "shop"); await ok(root, "create", "orchestrator", "gateway", "--runtime", "pso"); await ok(root, "create", "orchestrator", "backoffice", "--runtime", "pso"); await ok(root, "create", "service", "catalog");

    // 1. pso deploy:init: the API server itself (strict decoding, admission) accepts every file; nothing is created
    await ok(root, "deploy:init", "--target", "kubernetes", "--registry", "registry.example.com/shop", "--tag", "1.0.0");
    for (const f of ["gateway", "backoffice", "catalog", "config.example"]) {
      const text = readFileSync(join(root, "deploy", "kubernetes", `${f}.yaml`), "utf8").replaceAll("namespace: pso", `namespace: ${ns}`);
      k.kubectl(["apply", "--dry-run=server", "-f", "-"], text);
    }

    // 2. pso release:deploy: both orchestrators have a route, the service has none
    const ws = JSON.parse(readFileSync(join(root, "pso.workspace.json"), "utf8")) as WorkspaceConfig;
    const service = (name: string, port: number, extra: object) => ({ name, runtime: "node", port, instances: 1, health: { readyPath: "/health/ready", timeoutSeconds: 90 }, shutdownGraceSeconds: 5, ...extra });
    const d = decl("prod", { services: [
      ...["gateway", "backoffice"].map((n, i) => service(n, 8080 + i, { route: { path: "/" }, dependsOn: ["catalog"], env: { SERVICE_NAME: n, PSO_UPSTREAM_CATALOG: "catalog:8090", ...orchestratorIsolation(ws, n) } })),
      service("catalog", 8090, { env: { SERVICE_NAME: "catalog" } }),
    ] as unknown as DeploymentDecl["services"] });
    assert.deepEqual(validateDeployment(d).filter((x) => x.level === "error"), []);
    writeFileSync(join(root, "deploy", "production.deployment.pso.ts"), declFile(d));
    writeFileSync(join(root, "deploy", "production.images.json"), JSON.stringify({ images: { gateway: img, backoffice: img, catalog: img } }));
    const cloud = new Cloud({ store: new LocalStore(mkdtempSync(join(tmpdir(), "pso-k8s-adm-"))), creds: new MemoryCredentialProvider() });
    setInput({ ...defaultInput, interactive: false, confirm: async () => false }); setCloudFactory(() => cloud);
    await ok(root, "connection:add", "prod", "--provider", "kubernetes", "--context", k.context, "--namespace", ns, "--kubeconfig", k.kubeconfig);
    await ok(root, "signer:generate", "bot"); await ok(root, "trust:add", "production", "--signer", "bot", "--yes");
    const signed = join(base, "signed.json");
    await ok(root, "release:sign", "production", "--signer", "bot", "--sequence", "1", "--out", signed);
    await ok(root, "release:deploy", "production", "--signed", signed, "--yes");
    const env = (n: string) => Object.fromEntries((JSON.parse(k.kubectl(["-n", ns, "get", "deployment", n, "-o", "json"])).spec.template.spec.containers[0].env as Array<{ name: string; value?: string }>).map((e) => [e.name, e.value]));
    assert.equal(env("gateway")["RATE_LIMIT_PREFIX"], undefined); assert.equal(env("backoffice")["RATE_LIMIT_PREFIX"], "pso:rl:backoffice:"); assert.equal(env("backoffice")["PSO_CHANNELS_REDIS_PREFIX"], "pso:channels:backoffice");

    const live = (n: string) => JSON.parse(k.kubectl(["-n", ns, "get", "deployment", n, "-o", "json"])).spec.template.spec.containers[0].livenessProbe.httpGet.path as string;
    assert.deepEqual(["gateway", "backoffice", "catalog"].map(live), ["/health/live", "/health/live", "/health/ready"], "an outage of Redis restarts no orchestrator");

    // from a pod: every orchestrator answers anyone and reaches the service; a stranger does not reach the service
    const get = (from: string[], url: string) => k.try(["-n", ns, "exec", ...from, "--", "node", "-e", `fetch(${JSON.stringify(url)},{signal:AbortSignal.timeout(5000)}).then(r=>r.json()).then(j=>console.log(j.service),()=>console.log("blocked"))`]).stdout.trim();
    k.kubectl(["-n", ns, "run", "stranger", `--image=${img}`, "--restart=Never"]); k.kubectl(["-n", ns, "wait", "--for=condition=Ready", "pod/stranger", "--timeout=60s"]);
    for (const [n, port] of [["gateway", 8080], ["backoffice", 8081]] as const) {
      assert.equal(get(["stranger"], `http://${n}:${port}/`), n);
      assert.equal(get([`deploy/${n}`], "http://catalog:8090/"), "catalog", `${n} reaches the service`);
    }
    assert.equal(get(["stranger"], "http://catalog:8090/"), "blocked", "kind enforces NetworkPolicy: only the orchestrators reach the service");
  } finally {
    setCloudFactory(() => new Cloud()); setInput(defaultInput);
    if (reuse) k.try(["delete", "namespace", ns, "--wait=false"]);
    k.stop(); rmSync(base, { recursive: true, force: true });
  }
});
