import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createDevCertificate } from "@pso/core";
import { Cloud, LocalStore, MemoryCredentialProvider, rbacManifests, type DeploymentDecl } from "@pso/deploy";
import { setCloudFactory, setInput, defaultInput } from "../src/commands-cloud.ts";
import { KindCluster, must, reuse, sh, skipReason } from "./kind.ts";
import { pso, tmp } from "./helpers.ts";

/**
 * A generated orchestrator and the Spring service it calls on a real Kubernetes cluster, with the images their own Dockerfiles build:
 *   1. `pso deploy:init --target kubernetes` plus the Kustomize overlay the documentation asks for (HTTPS to the service, a private identity
 *      provider, a shared Redis over TLS);
 *   2. both published with signed releases through a Kubernetes connection: the service with HTTPS probes and its certificate as files.
 * Needs what cloud-kubernetes.test.ts needs. The same requirements for every framework. Slow the first time (Maven, npm and two image builds).
 */
export async function kubernetesSuite({ framework, create = [] }: { framework: string; create?: string[] }): Promise<void> {
  const skip = skipReason();
  const k = new KindCluster(), ns = `pso-${framework}-${k.id}`, deps = `${ns}-deps`;
  const base = tmp(`pso-${framework}-k8s-`), root = join(base, "shop"), gwDir = join(root, "orchestrators", "gateway");
  const keys = await generateKeyPair("ES256", { extractable: true });
  let caKey = ""; let tls: Record<string, string>;
  const dbPassword = randomBytes(12).toString("hex"), images: Record<string, string> = {}, outputs: string[] = [];
  const run = async (...a: string[]) => { const r = await pso(root, ...a); outputs.push(r.out, r.err); return r; };
  const ok = async (...a: string[]) => { const r = await run(...a); assert.equal(r.code, 0, `pso ${a.join(" ")}\n${r.out}${r.err}`); return r.out; };
  const token = (scope: string, sub = "dev", audience = "shop") => new SignJWT({ scope }).setProtectedHeader({ alg: "ES256", kid: "k1" }).setIssuer("https://idp.test").setAudience(audience).setSubject(sub).setIssuedAt().setExpirationTime("30m").sign(keys.privateKey);
  const kc = (...a: string[]) => k.kubectl(["-n", ns, ...a]);
  const apply = (...objects: object[]) => k.kubectl(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: objects }));
  const pods = (name: string): Array<{ metadata: { name: string; uid: string; deletionTimestamp?: string }; status: { podIP: string; containerStatuses?: Array<{ ready: boolean; restartCount: number }> } }> => (JSON.parse(kc("get", "pods", "-l", `app.kubernetes.io/name=${name}`, "-o", "json")) as { items: never[] }).items;
  const uids = (name: string) => pods(name).filter((p) => !p.metadata.deletionTimestamp && p.status.containerStatuses?.[0]?.ready).map((p) => p.metadata.uid).sort();

  // requests come from a pod of another namespace: what an Ingress controller would be
  interface Call { method?: string; path: string; token?: string; body?: unknown }
  interface Answer { status: number; type: string; body: string; headers: Record<string, string> }
  const CLIENT = `const calls=JSON.parse(require("fs").readFileSync(0,"utf8")),base=process.argv[1],out=[];(async()=>{for(const c of calls){try{const r=await fetch(base+c.path,{method:c.method??"GET",headers:{...(c.token?{authorization:"Bearer "+c.token}:{}),...(c.body?{"content-type":"application/json"}:{})},...(c.body?{body:JSON.stringify(c.body)}:{}),signal:AbortSignal.timeout(10000)});out.push({status:r.status,type:r.headers.get("content-type")??"",body:await r.text(),headers:Object.fromEntries(r.headers)})}catch(e){out.push({status:0,type:"",body:String(e.cause?.code??e.message),headers:{}})}}console.log(JSON.stringify(out))})()`;
  const ask = (calls: Call[], to = `http://gateway.${ns}.svc:3000`): Answer[] => JSON.parse(k.kubectl(["-n", deps, "exec", "-i", "client", "--", "node", "-e", CLIENT, to], JSON.stringify(calls))) as Answer[];
  const LOAD = `const http=require("http"),[url,token]=process.argv.slice(1);let stop=false,n=0;const bad={};process.stdin.on("end",()=>{stop=true}).resume();const one=()=>new Promise(d=>{const f=e=>{bad[e]=(bad[e]??0)+1;d()};const r=http.get(url,{agent:false,headers:{authorization:"Bearer "+token},timeout:8000},x=>{x.resume();x.on("end",()=>{if(x.statusCode!==200)bad[x.statusCode]=(bad[x.statusCode]??0)+1;d()})});r.on("timeout",()=>r.destroy(new Error("timeout")));r.on("error",e=>f(e.code??e.message))});console.log("started");Promise.all([0,1,2].map(async()=>{while(!stop){await one();n++;await new Promise(r=>setTimeout(r,40))}})).then(()=>console.log(JSON.stringify({n,bad})))`;
  /** Continuous requests, one connection each, while `work` runs. */
  async function underLoad(work: () => Promise<void>): Promise<{ n: number; bad: Record<string, number> }> {
    const p = spawn("kubectl", ["--kubeconfig", k.kubeconfig, "--context", k.context, "-n", deps, "exec", "-i", "client", "--", "node", "-e", LOAD, `http://gateway.${ns}.svc:3000/products`, await token("products:read", "load")], { windowsHide: true });
    let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
    const closed = new Promise<void>((r) => p.on("close", () => r()));
    for (let i = 0; i < 100 && !out.includes("started"); i++) await new Promise((r) => setTimeout(r, 100));
    try { await work(); } finally { p.stdin.end(); await closed; }
    return JSON.parse(out.trim().split("\n").at(-1)!) as { n: number; bad: Record<string, number> };
  }
  const problem = (r: Answer, status: number) => { assert.equal(r.status, status, r.body); assert.match(r.type, /application\/problem\+json/); assert.equal((JSON.parse(r.body) as { status: number }).status, status); };
  /** What every caller sees, whichever way the orchestrator was published. */
  async function contract(sku: string): Promise<void> {
    const rw = await token("products:read products:write"), read = await token("products:read"), product = { sku, name: "Keyboard", price: "49.90" };
    const r = ask([{ path: "/products" }, { path: "/products", token: await token("products:read", "dev", "another-api") }, { path: "/products", token: await token("other:read") }, { method: "POST", path: "/products", token: read, body: product },
      { method: "POST", path: "/products", token: rw, body: { sku: "x", unknown: 1 } }, { path: "/not-declared", token: rw }, { path: "/products/00000000-0000-4000-8000-000000000000", token: rw }]);
    [401, 401, 403, 403, 400, 404, 404].forEach((s, i) => problem(r[i]!, s));
    const [made, twice] = ask([{ method: "POST", path: "/products", token: rw, body: product }, { method: "POST", path: "/products", token: rw, body: product }]);
    assert.equal(made!.status, 201, made!.body); problem(twice!, 409);
    const id = (JSON.parse(made!.body) as { id: string }).id;
    const [put, list] = ask([{ method: "PUT", path: `/products/${id}`, token: rw, body: { ...product, name: `Keyboard ${sku}`, active: true } }, { path: "/products", token: read }]);
    assert.equal(put!.status, 200, put!.body); assert.ok(list!.body.includes(`Keyboard ${sku}`), list!.body);
    assert.equal(k.kubectl(["-n", deps, "exec", "deploy/postgres", "--", "psql", "-U", "catalog", "-At", "-c", `select name from products where sku='${sku}'`]).trim(), `Keyboard ${sku}`, "the row is in PostgreSQL");
  }

  const jwt = { PSO_JWT_ISSUER: "https://idp.test", PSO_JWT_AUDIENCE: "shop", PSO_JWT_JWKS_URI: `https://idp.${deps}.svc:8443/jwks.json`, PSO_JWT_ALGORITHMS: "ES256" };
  const privateIdp = { PSO_JWT_JWKS_PRIVATE_HOSTS: `idp.${deps}.svc:8443`, PSO_JWT_JWKS_TRUSTED_HOSTS: `idp.${deps}.svc`, PSO_JWT_JWKS_CA_FILE: "/run/pso/tls/ca.crt" };
  const catalogEnv = { SPRING_PROFILES_ACTIVE: "prod", PSO_RATE_LIMIT_PER_MINUTE: "6000", DB_URL: `jdbc:postgresql://postgres.${deps}.svc:5432/catalog`, DB_USER: "catalog", SERVER_SSL_CERTIFICATE: "file:/run/pso/tls/tls.crt", SERVER_SSL_CERTIFICATE_PRIVATE_KEY: "file:/run/pso/tls/tls.key" };
  const envList = (e: Record<string, string>) => Object.entries(e).map(([name, value]) => ({ name, value }));
  const deployment = (name: string, image: string, port: number, rest: object, volumes: object[] = []) => [
    { apiVersion: "apps/v1", kind: "Deployment", metadata: { name, namespace: deps }, spec: { selector: { matchLabels: { app: name } }, template: { metadata: { labels: { app: name } }, spec: { terminationGracePeriodSeconds: 1, containers: [{ name, image, ...rest }], volumes } } } },
    { apiVersion: "v1", kind: "Service", metadata: { name, namespace: deps }, spec: { selector: { app: name }, ports: [{ port }] } }];

  before(async () => {
    if (skip) return;

    assert.equal((await pso(base, "create", "workspace", "shop")).code, 0);
    await ok("create", "service", "catalog"); await ok("create", "orchestrator", "gateway", ...create); // bound to the catalog
    assert.match(readFileSync(join(root, "pso.workspace.json"), "utf8"), new RegExp(`"framework": "${framework}"`));
    const pj = join(gwDir, "package.json"), j = JSON.parse(readFileSync(pj, "utf8")) as { dependencies: Record<string, string> };
    j.dependencies["ioredis"] = "^5.4.1"; writeFileSync(pj, JSON.stringify(j, null, 2));
    await ok("docker:init", "--vendor");
    await k.start();
    // the authority of the private identity provider, the service and Redis
    const ca = createDevCertificate({ commonName: "test CA", ca: true, notAfter: new Date(Date.now() + 864e5) } as never);
    const cert = (names: string[]) => { const c = createDevCertificate({ commonName: names[0]!, names, issuer: ca, client: true, notAfter: new Date(Date.now() + 864e5) } as never); return { "tls.crt": c.certPem, "tls.key": c.keyPem, "ca.crt": ca.certPem }; };
    caKey = ca.keyPem;
    const reg = `${k.registryHost}/shop`, push = (tag: string) => /digest: (sha256:[0-9a-f]{64})/.exec(must(sh("docker", ["push", tag]), `push ${tag}`))![1]!;
    for (const [name, dir] of [["gateway", gwDir], ["catalog", join(root, "services", "catalog")]] as const) { must(sh("docker", ["build", "-q", "-t", `${reg}/${name}:1.0.0`, dir], { timeout: 900_000 }), `docker build ${name}`); images[name] = `${reg}/${name}@${push(`${reg}/${name}:1.0.0`)}`; }
    const variant = join(base, "variant"); mkdirSync(variant); const c = cert(["catalog"]), g = cert(["gateway"]);
    tls = { "shop-ca": ca.certPem, "catalog-tls-crt": c["tls.crt"], "catalog-tls-key": c["tls.key"], "gateway-client-crt": g["tls.crt"], "gateway-client-key": g["tls.key"] };
    for (const [v, extra] of [["v1", ""], ["v2", ""], ["broken", `RUN printf '%s\\n' 'throw new Error("broken release");' > dist/main.js\n`]] as const) {
      writeFileSync(join(variant, "Dockerfile"), `FROM ${reg}/gateway:1.0.0\nLABEL release=${v}\n${extra}`);
      must(sh("docker", ["build", "-q", "-t", `${reg}/gateway:${v}`, variant]), `docker build ${v}`); images[v] = `${reg}/gateway@${push(`${reg}/gateway:${v}`)}`;
    }
    for (const [from, to] of [["postgres:17-alpine", "postgres"], ["redis:7.4-alpine", "redis"], ["node:24-alpine", "node"]] as const) {
      if (sh("docker", ["image", "inspect", from]).status !== 0) must(sh("docker", ["pull", "-q", from]), `docker pull ${from}`);
      must(sh("docker", ["tag", from, `${reg}/${to}:1`]), "docker tag"); push(`${reg}/${to}:1`);
    }
    // what the cluster already has: PostgreSQL, Redis over TLS only, an identity provider over HTTPS, and a client
    k.kubectl(["create", "namespace", deps]);
    for (let i = 0; i < 60 && k.try(["-n", deps, "get", "serviceaccount", "default"]).status !== 0; i++) await new Promise((r) => setTimeout(r, 500)); // a new cluster creates it a moment later, and a pod needs it
    const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "ES256", use: "sig" }, mount = (name: string) => ({ volumeMounts: [{ name: "tls", mountPath: "/tls" }], name });
    const secret = (namespace: string, name: string, stringData: object) => ({ apiVersion: "v1", kind: "Secret", metadata: { name, namespace }, stringData });
    apply(secret(deps, "idp-tls", cert([`idp.${deps}.svc`])), secret(deps, "redis-tls", cert([`redis.${deps}.svc`])),
      ...deployment("postgres", `${reg}/postgres:1`, 5432, { env: envList({ POSTGRES_USER: "catalog", POSTGRES_DB: "catalog", POSTGRES_PASSWORD: dbPassword }), readinessProbe: { exec: { command: ["pg_isready", "-h", "127.0.0.1", "-U", "catalog"] }, periodSeconds: 2 } }),
      ...deployment("redis", `${reg}/redis:1`, 6380, { ...mount("redis"), command: ["redis-server", "--port", "0", "--tls-port", "6380", "--tls-cert-file", "/tls/tls.crt", "--tls-key-file", "/tls/tls.key", "--tls-ca-cert-file", "/tls/ca.crt", "--tls-auth-clients", "no"] }, [{ name: "tls", secret: { secretName: "redis-tls" } }]),
      ...deployment("idp", `${reg}/node:1`, 8443, { ...mount("idp"), env: envList({ JWKS: JSON.stringify({ keys: [jwk] }) }), command: ["node", "-e", `const f=require("fs");require("https").createServer({cert:f.readFileSync("/tls/tls.crt"),key:f.readFileSync("/tls/tls.key")},(q,r)=>{r.writeHead(200,{"content-type":"application/json"});r.end(process.env.JWKS)}).listen(8443)`] }, [{ name: "tls", secret: { secretName: "idp-tls" } }]),
      { apiVersion: "v1", kind: "Pod", metadata: { name: "client", namespace: deps }, spec: { terminationGracePeriodSeconds: 1, containers: [{ name: "client", image: `${reg}/node:1`, command: ["sleep", "7200"] }] } });

    // the generated files, untouched, and an overlay with what docs/operations/servers/cloud-descriptors.md says you supply
    await ok("deploy:init", "--target", "kubernetes", "--registry", reg, "--tag", "1.0.0"); await ok("deploy:validate", "--target", "kubernetes");
    const overlay = join(root, "deploy", "overlay"); mkdirSync(overlay);
    const patch = (name: string, env: object[], container: object = {}) => ({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name, namespace: "pso" }, spec: { template: { spec: { containers: [{ name, env: [...env, ...envList(privateIdp)], volumeMounts: [{ name: "tls", mountPath: "/run/pso/tls", readOnly: true }], ...container }], volumes: [{ name: "tls", secret: { secretName: `${name}-tls` } }] } } } });
    const https = { httpGet: { scheme: "HTTPS" } };
    writeFileSync(join(overlay, "kustomization.yaml"), JSON.stringify({ apiVersion: "kustomize.config.k8s.io/v1beta1", kind: "Kustomization", namespace: ns,
      resources: ["namespace", "gateway", "catalog"].map((f) => `../kubernetes/${f}.yaml`), configMapGenerator: [{ name: "pso-jwt", literals: Object.entries(jwt).map(([a, b]) => `${a}=${b}`) }], generatorOptions: { disableNameSuffixHash: true },
      patches: [
        { patch: JSON.stringify(patch("gateway", envList({ PSO_UPSTREAM_CATALOG_TLS: "true", PSO_UPSTREAM_CATALOG_TLS_CA_FILE: "/run/pso/tls/ca.crt", NODE_EXTRA_CA_CERTS: "/run/pso/tls/ca.crt", RATE_LIMIT_PROVIDER: "redis", RATE_LIMIT_REDIS_URL: `rediss://redis.${deps}.svc:6380`, RATE_LIMIT_PER_MINUTE: "6000" }))) },
        { patch: JSON.stringify(patch("catalog", [...envList(catalogEnv), { name: "DB_PASSWORD", valueFrom: { secretKeyRef: { name: "catalog-db", key: "password" } } }], { readinessProbe: https, livenessProbe: https })) },
      ] }, null, 2));
    const text = must(sh("kubectl", ["kustomize", "--load-restrictor", "LoadRestrictionsNone", overlay]), "kubectl kustomize");
    for (const d of ["postgres", "redis", "idp"]) k.kubectl(["-n", deps, "rollout", "status", `deploy/${d}`, "--timeout=120s"]);
    k.kubectl(["create", "namespace", ns]);
    apply(secret(ns, "gateway-tls", { "ca.crt": ca.certPem }), secret(ns, "catalog-tls", cert(["catalog"])), secret(ns, "catalog-db", { password: dbPassword }));
    k.kubectl(["apply", "-f", "-"], text);
  }, { timeout: 40 * 60_000 });
  after(() => {
    setCloudFactory(() => new Cloud()); setInput(defaultInput);
    if (!skip) { if (reuse && !process.env["PSO_K8S_E2E_KEEP"]) k.try(["delete", "namespace", ns, deps, "--wait=false"]); k.stop(); }
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  });

  test(`deploy:init on a real cluster: two ${framework} and two Spring replicas under the restricted Pod Security Standard, and the CRUD down to PostgreSQL`, { skip, timeout: 600_000 }, async () => {
    assert.equal(k.kubectl(["get", "namespace", ns, "-o", "jsonpath={.metadata.labels.pod-security\\.kubernetes\\.io/enforce}"]), "restricted");
    for (const d of ["catalog", "gateway"]) kc("rollout", "status", `deploy/${d}`, "--timeout=240s");
    assert.equal(uids("gateway").length, 2); assert.equal(uids("catalog").length, 2);
    assert.equal(kc("exec", "deploy/gateway", "--", "id", "-u").trim(), "1000"); assert.notEqual(k.try(["-n", ns, "exec", "deploy/gateway", "--", "touch", "/app/x"]).status, 0, "the root file system is read-only");
    await contract("K8S-1");
    assert.equal(ask([{ path: "/actuator/health" }], `https://catalog.${ns}.svc:8081`)[0]!.status, 0, "only the orchestrator reaches the service");
    assert.match(k.kubectl(["-n", deps, "exec", "deploy/redis", "--", "redis-cli", "--tls", "--insecure", "-p", "6380", "keys", "*"]), /^pso:rl:/m, "both replicas count in one Redis, over TLS");
  });

  test("a container that stops is started again, and the logs have the requests and no token", { skip, timeout: 300_000 }, async () => {
    const t = await token("products:read"), name = pods("gateway")[0]!.metadata.name;
    k.try(["-n", ns, "exec", name, "--", "node", "-e", "process.kill(1,'SIGTERM')"]);
    const restarted = () => { const s = pods("gateway").find((p) => p.metadata.name === name)?.status.containerStatuses?.[0]; return !!s?.ready && s.restartCount > 0; };
    for (let i = 0; i < 60 && !restarted(); i++) await new Promise((r) => setTimeout(r, 1000));
    assert.ok(restarted(), "the pod is ready again"); assert.equal(ask([{ path: "/products", token: t }])[0]!.status, 200);
    const log = kc("logs", "-l", "app.kubernetes.io/name=gateway", "--tail=-1");
    assert.match(log, /"path":"\/products"/); assert.ok(!log.includes("Bearer ey") && !log.includes(t));
  });

  test("signed releases through a Kubernetes connection: deploy, update, broken release and rollback under traffic", { skip, timeout: 1_500_000 }, async () => {
    // both now belong to PSO: nothing of the manifests stays
    kc("delete", "deployment,service", "gateway", "catalog", "--wait=true"); kc("delete", "networkpolicy", "--all"); kc("wait", "--for=delete", "pod", "-l", "app.kubernetes.io/part-of=pso", "--timeout=90s");
    kc("create", "serviceaccount", "pso-deployer"); k.kubectl(["apply", "-f", "-"], rbacManifests(ns, { kind: "ServiceAccount", name: "pso-deployer" }));
    const cluster = (JSON.parse(k.kubectl(["config", "view", "--raw", "--minify", "-o", "json"])) as { clusters: Array<{ cluster: object }> }).clusters[0]!.cluster, file = join(base, "deployer.kubeconfig");
    writeFileSync(file, JSON.stringify({ apiVersion: "v1", kind: "Config", clusters: [{ name: "c", cluster }], users: [{ name: "d", user: { token: kc("create", "token", "pso-deployer", "--duration=2h").trim() } }], contexts: [{ name: "d", context: { cluster: "c", user: "d", namespace: ns } }] }));
    const mk = () => new Cloud({ store: new LocalStore(mkdtempSync(join(tmpdir(), `pso-${framework}-home-`))), creds: new MemoryCredentialProvider() }), deployer = mk(), admin = mk();
    const redisUrl = `rediss://redis.${deps}.svc:6380`; setInput({ ...defaultInput, interactive: false, confirm: async () => false, secret: async (prompt) => { const v = ({ ...tls, "redis-url": redisUrl, "db-password": dbPassword } as Record<string, string>)[/^Value of (.+): $/.exec(prompt)![1]!]; assert.ok(v, prompt); return v; } });
    const decl: DeploymentDecl = { name: "shop", environment: "production", connection: { provider: "kubernetes", credentials: "prod" }, source: { provider: "artifact", path: "deploy/production.images.json" },
      services: [{ name: "catalog", runtime: "java", port: 8081, instances: 2, health: { readyPath: "/actuator/health", scheme: "https", timeoutSeconds: 300 }, shutdownGraceSeconds: 40, resources: { memoryMb: 768 }, secrets: { DB_PASSWORD: "db-password" },
        files: { "/run/pso/tls/tls.crt": "catalog-tls-crt", "/run/pso/tls/tls.key": "catalog-tls-key", "/run/pso/tls/ca.crt": "shop-ca" }, env: { ...jwt, ...privateIdp, ...catalogEnv } },
      { name: "gateway", dependsOn: ["catalog"], files: { "/run/pso/tls/ca.crt": "shop-ca", "/run/pso/client/tls.crt": "gateway-client-crt", "/run/pso/client/tls.key": "gateway-client-key" }, runtime: "node", port: 3000, instances: 2, route: { path: "/" }, health: { path: "/health/live", readyPath: "/health/ready", timeoutSeconds: 120 }, shutdownGraceSeconds: 20, secrets: { RATE_LIMIT_REDIS_URL: "redis-url" },
        env: { ...jwt, ...privateIdp, NODE_EXTRA_CA_CERTS: "/run/pso/tls/ca.crt", PSO_UPSTREAM_CATALOG: "catalog:8081", PSO_UPSTREAM_CATALOG_PREFIX: "/catalog", PSO_UPSTREAM_CATALOG_TLS: "true", PSO_UPSTREAM_CATALOG_TLS_CA_FILE: "/run/pso/tls/ca.crt", PSO_UPSTREAM_CATALOG_TLS_CERT_FILE: "/run/pso/client/tls.crt", PSO_UPSTREAM_CATALOG_TLS_KEY_FILE: "/run/pso/client/tls.key", RATE_LIMIT_PROVIDER: "redis", RATE_LIMIT_PER_MINUTE: "6000" } }],
      strategy: { type: "rolling", autoRollback: true, retention: { keep: 5 } } } as DeploymentDecl;
    const declare = (d: DeploymentDecl) => writeFileSync(join(root, "deploy", "production.deployment.pso.ts"), `import { defineDeployment } from "@pso/deploy";\nexport default defineDeployment(${JSON.stringify(d, null, 2)});\n`); declare(decl);
    // the same, and catalog refuses a caller without a client certificate
    const mutual = structuredClone(decl), cat = mutual.services![0]!; const T = "/run/pso/tls"; cat.health!.clientCertificate = { cert: `${T}/tls.crt`, key: `${T}/tls.key`, ca: `${T}/ca.crt` };
    // and its certificates come from cert-manager, which renews them: Spring Boot reads them again with an SSL bundle, the orchestrator by itself
    const from = (secret: string, dir: string) => ({ [`${dir}/tls.crt`]: { secret, key: "tls.crt" }, [`${dir}/tls.key`]: { secret, key: "tls.key" } });
    cat.files = { ...from("catalog-cert", T), [`${T}/ca.crt`]: { secret: "catalog-cert", key: "ca.crt" } }; mutual.services![1]!.files = { ...from("gateway-cert", "/run/pso/client"), [`${T}/ca.crt`]: { secret: "gateway-cert", key: "ca.crt" } };
    delete cat.env!["SERVER_SSL_CERTIFICATE"]; delete cat.env!["SERVER_SSL_CERTIFICATE_PRIVATE_KEY"]; const pem = "SPRING_SSL_BUNDLE_PEM_WEB";
    Object.assign(cat.env!, { SERVER_SSL_BUNDLE: "web", SERVER_SSL_CLIENT_AUTH: "need", [`${pem}_RELOADONUPDATE`]: "true", [`${pem}_KEYSTORE_CERTIFICATE`]: `file:${T}/tls.crt`, [`${pem}_KEYSTORE_PRIVATEKEY`]: `file:${T}/tls.key`, [`${pem}_TRUSTSTORE_CERTIFICATE`]: `file:${T}/ca.crt` });
    // called from inside the pod of catalog, where no network policy decides
    const bare = (...x: string[]) => k.try(["-n", ns, "exec", "deploy/catalog", "--", "curl", "-sS", "-o", "/dev/null", "-w", "%{http_code}", "--cacert", "/run/pso/tls/ca.crt", ...x, "--resolve", "catalog:8081:127.0.0.1", "https://catalog:8081/actuator/health"]);
    const publish = async (v: string, seq: number) => { writeFileSync(join(root, "deploy", "production.images.json"), JSON.stringify({ images: { gateway: images[v], catalog: images["catalog"] } })); const f = join(base, `signed-${seq}.json`); await ok("release:sign", "production", "--signer", "bot", "--sequence", String(seq), "--out", f); return run("release:deploy", "production", "--signed", f, "--yes"); };
    setCloudFactory(() => deployer);
    await ok("connection:add", "prod", "--provider", "kubernetes", "--context", "d", "--namespace", ns, "--kubeconfig", file); await ok("signer:generate", "bot");
    writeFileSync(join(base, "bot.pub.pem"), deployer.signers()[0]!.publicKey);
    setCloudFactory(() => admin);
    await ok("connection:add", "prod", "--provider", "kubernetes", "--context", k.context, "--namespace", ns, "--kubeconfig", k.kubeconfig); await ok("trust:add", "production", "--public-key-file", join(base, "bot.pub.pem"), "--name", "bot", "--yes");
    setCloudFactory(() => deployer);
    await ok("pipeline:validate", "production"); for (const s of ["redis-url", "db-password", "catalog-tls-crt", "catalog-tls-key", "gateway-client-crt", "gateway-client-key"]) await ok("environment:secret", "production", s);
    const early = await publish("v1", 1); assert.equal(early.code, 1); assert.match(early.out + early.err, /secret "shop-ca" .* does not exist/, "a missing file is found before anything is applied"); assert.equal(pods("gateway").length, 0);
    await ok("environment:secret", "production", "shop-ca");
    const first = await publish("v1", 1); assert.equal(first.code, 0, first.out + first.err);
    assert.match(kc("exec", "deploy/catalog", "--", "ls", "-lnL", "/run/pso/tls/tls.key"), /^-r--r----- .* 10001 /, "only the user of the pod reads the key");
    assert.equal(ask([{ path: "/actuator/health" }], `https://catalog.${ns}.svc:8081`)[0]!.status, 0, "only the orchestrator reaches the service");
    await contract("K8S-2"); assert.equal(bare().stdout, "200", "HTTPS, and no client certificate is asked for");

    // cert-manager, pinned: until it writes the Secrets, the plan stops
    declare(mutual); const without = await publish("v2", 2); assert.equal(without.code, 1); assert.match(without.out + without.err, /Secret catalog-cert does not exist .*kubectl describe certificate/);
    const manifest = Buffer.from(await (await fetch("https://github.com/cert-manager/cert-manager/releases/download/v1.22.0/cert-manager.yaml")).arrayBuffer()); assert.equal(createHash("sha256").update(manifest).digest("hex"), "31988d40b809e2a07393c3fbcb954601bc262fb50e2c6bfb394f8acf57a348fd");
    k.kubectl(["apply", "-f", "-"], manifest.toString("utf8")); for (const d of ["cert-manager", "cert-manager-cainjector", "cert-manager-webhook"]) k.kubectl(["-n", "cert-manager", "rollout", "status", `deploy/${d}`, "--timeout=300s"]);
    const cm = (kind: string, name: string, spec: object) => ({ apiVersion: "cert-manager.io/v1", kind, metadata: { name, namespace: ns }, spec });
    const wanted = JSON.stringify({ apiVersion: "v1", kind: "List", items: [{ apiVersion: "v1", kind: "Secret", type: "kubernetes.io/tls", metadata: { name: "test-ca", namespace: ns }, stringData: { "tls.crt": tls["shop-ca"], "tls.key": caKey } }, cm("Issuer", "test-ca", { ca: { secretName: "test-ca" } }),
      ...["catalog", "gateway"].map((n) => cm("Certificate", n, { secretName: `${n}-cert`, dnsNames: [n], duration: "24h", usages: ["server auth", "client auth"], issuerRef: { name: "test-ca" } }))] });
    for (let i = 0; ; i++) { const r = sh("kubectl", ["--kubeconfig", k.kubeconfig, "--context", k.context, "apply", "-f", "-"], { input: wanted }); if (r.status === 0) break; assert.ok(i < 30, r.stderr); await new Promise((x) => setTimeout(x, 3000)); } // its webhook answers a moment later
    kc("wait", "--for=condition=Ready", "certificate/catalog", "certificate/gateway", "--timeout=120s");
    { const wrong = structuredClone(mutual); wrong.services![0]!.files![`${T}/tls.crt`] = { secret: "catalog-cert", key: "nope" }; declare(wrong); const p = await run("release:plan", "production"); assert.match(p.out, /Secret catalog-cert has no nope \(it has ca\.crt, tls\.crt, tls\.key\)/); declare(mutual); }
    const served = () => { const js = "const f=require('fs').readFileSync,s=require('tls').connect({host:process.argv[1],port:8081,servername:'catalog',ca:f('/run/pso/tls/ca.crt'),cert:f('/run/pso/client/tls.crt'),key:f('/run/pso/client/tls.key')},()=>{console.log(s.getPeerCertificate().serialNumber);process.exit(0)}).on('error',e=>{console.error(e.message);process.exit(1)})";
      return pods("catalog").filter((p) => !p.metadata.deletionTimestamp).map((p) => kc("exec", "deploy/gateway", "--", "node", "-e", js, p.status.podIP).trim()).sort(); };
    const stored = (n: string) => new X509Certificate(Buffer.from(kc("get", "secret", `${n}-cert`, "-o", "jsonpath={.data.tls\\.crt}"), "base64")).serialNumber;

    const v1 = uids("gateway"); let v2: string[] = [];
    const load = await underLoad(async () => {
      const up = await publish("v2", 2); assert.equal(up.code, 0, up.out + up.err); await contract("K8S-3");
      assert.notEqual(bare().status, 0, "no certificate, no answer"); assert.equal(bare("--cert", "/run/pso/tls/tls.crt", "--key", "/run/pso/tls/tls.key").stdout, "200");
      v2 = uids("gateway"); assert.ok(v2.every((u) => !v1.includes(u)), "every pod is new");
      // cert-manager renews both certificates: every pod serves the new one, and none restarts
      const before = [uids("catalog"), uids("gateway")], old = stored("catalog"), oldClient = stored("gateway"); assert.deepEqual(served(), [old, old]);
      for (const n of ["catalog", "gateway"]) kc("patch", "certificate", n, "--subresource=status", "--type=merge", "-p", JSON.stringify({ status: { conditions: [{ type: "Issuing", status: "True", reason: "ManuallyTriggered", message: "test", lastTransitionTime: new Date().toISOString().replace(/\.\d+Z/, "Z") }] } }));
      for (let i = 0; i < 60 && (stored("catalog") === old || stored("gateway") === oldClient); i++) await new Promise((x) => setTimeout(x, 1000));
      const fresh = stored("catalog"); assert.notEqual(fresh, old); assert.notEqual(stored("gateway"), oldClient);
      for (let i = 0; i < 60 && served().some((x) => x !== fresh); i++) await new Promise((x) => setTimeout(x, 3000)); // the kubelet updates the files within about a minute
      assert.deepEqual(served(), [fresh, fresh], "the renewed certificate is served"); assert.deepEqual([uids("catalog"), uids("gateway")], before, "without a restart"); await contract("K8S-4");
      const bad = await publish("broken", 3); assert.equal(bad.code, 1); assert.match(bad.out, /ROLLED_BACK/); assert.match(bad.out, /cannot start: (CrashLoopBackOff|Error|restarting)[\s\S]*last lines of gateway-[\s\S]*\| .*Error: broken release\n +\| +at /, "the whole error, with where it happened");
      assert.ok(v2.some((u) => uids("gateway").includes(u)), "the running release kept serving");
      const back = await run("release:rollback", "production", "--yes"); assert.equal(back.code, 0, back.out + back.err);
    });
    // a pod that is replaced keeps serving while the cluster stops sending it connections (preStop): not one request is lost
    assert.ok(load.n > 100, `${load.n} requests`); assert.deepEqual(load.bad, {}, JSON.stringify(load));
    assert.equal(uids("catalog").length, 2);
    assert.equal(kc("get", "deployment", "gateway", "-o", "jsonpath={.spec.template.spec.containers[0].image}"), images["v1"], "back to the first release");
    const t = await token("products:read"); for (let i = 0; i < 6; i++) assert.equal(ask([{ path: "/products", token: t }])[0]!.status, 200); // each one a new connection, to either pod
    // the log of both replicas, each under the name of its pod, with its own lines
    const podNames = kc("get", "pods", "-l", "app.kubernetes.io/name=gateway", "-o", "json"), live = (JSON.parse(podNames).items as any[]).filter((p) => !p.metadata.deletionTimestamp).map((p) => p.metadata.name as string); assert.equal(live.length, 2);
    const logs = await ok("release:logs", "production", "--service", "gateway", "--bytes", "1000000"), sections = logs.split(/^### /m).slice(1);
    assert.deepEqual(sections.map((s) => s.split(" ")[0]).sort(), live.sort()); for (const s of sections) assert.match(s, /^\S+ \(ready, release s1-[0-9a-f]+\)\n(\(older lines[^\n]*\n)?\d{4}-[^ ]+Z {"ts":/);
    assert.match(logs, /"path":"\/products"/);
    // the default limit keeps the newest lines: the last one of the whole log is there
    const short = (await ok("release:logs", "production", "--service", "gateway")).split(/^### /m).slice(1); assert.equal(short.length, 2);
    for (const s of short) { const whole = sections.find((x) => x.split(" ")[0] === s.split(" ")[0])!; assert.match(s, /older lines left out/); assert.ok(s.includes(whole.trimEnd().split("\n").at(-1)!.slice(0, 30))); }
    for (const s of [redisUrl, dbPassword, tls["catalog-tls-key"]!.split("\n")[1]!]) assert.ok(!outputs.join("\n").includes(s), "a secret is never printed"); assert.ok(existsSync(file));
  });
}
