import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createDevCertificate } from "@pso/core";
import { Cloud, LocalStore, MemoryCredentialProvider, type DeploymentDecl } from "@pso/deploy";
import { setCloudFactory, setInput, defaultInput } from "../src/commands-cloud.ts";
import { KindCluster, must, reuse, sh, skipReason } from "./kind.ts";
import { pso, tmp } from "./helpers.ts";

/**
 * PSO Channels, PSO Dispatch and files on a real Kubernetes cluster, for the NestJS and the Fastify orchestrator, two replicas of everything,
 * with the images of the generated Dockerfiles and production settings (signed events, signed bus, TLS to Redis, the service and the file store):
 *   1. the manifests of `pso deploy:init`, with the files of the service on a persistent volume;
 *   2. signed releases through a Kubernetes connection, with the files in an S3 compatible store (RustFS), and an update under traffic.
 * Needs what cloud-kubernetes.test.ts needs.
 */
const S3_IMAGE = "rustfs/rustfs@sha256:2b7ab5b97481d4670de29826b09999ec809ad94e1825cec39642023477742620", ORIGIN = "https://shop.example";
const skip = skipReason(), k = new KindCluster(), base = tmp("pso-msg-k8s-"), deps = `msg-${k.id}-deps`, frameworks = ["nestjs", "fastify"] as const;
const keys = await generateKeyPair("ES256", { extractable: true });
const token = (sub: string, scopes: string) => new SignJWT({ scope: scopes }).setProtectedHeader({ alg: "ES256", kid: "k1" }).setIssuer("https://idp.test").setAudience("shop").setSubject(sub).setIssuedAt().setExpirationTime("60m").sign(keys.privateKey);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const until = async (what: string, f: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> => { for (const end = Date.now() + ms; !(await f());) { if (Date.now() > end) throw new Error(`not reached in time: ${what}`); await sleep(250); } };
const hex = (n: number) => randomBytes(n).toString("hex");
const secrets = { "redis-password": hex(16), "bus-secret": hex(32), "gateway-signing": hex(32), "docs-signing": hex(32), "s3-key": hex(10), "s3-secret": hex(20) };
const TAG = `1.0.0-${k.id}`; // one per run: a node keeps the image of a tag it already has
let reg = "", ca: ReturnType<typeof createDevCertificate>;
const images: Record<string, string> = {}, roots: Record<string, string> = {}, outputs: string[] = [];
const envList = (e: Record<string, string>) => Object.entries(e).map(([name, value]) => ({ name, value }));
const apply = (...items: object[]) => k.kubectl(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items }));
const secret = (namespace: string, name: string, stringData: object) => ({ apiVersion: "v1", kind: "Secret", metadata: { name, namespace }, stringData });
const certificate = (names: string[]) => { const c = createDevCertificate({ commonName: names[0]!, names, issuer: ca, client: true, notAfter: new Date(Date.now() + 864e5) } as never); return { "tls.crt": c.certPem, "tls.key": c.keyPem, "ca.crt": ca.certPem }; };

/** What `pso` generates for a service that stores files and an orchestrator that receives them, approves them and tells the browser. */
async function workspace(framework: string): Promise<string> {
  const name = `msg-${framework}`, root = join(base, name), G = ["--service", "gateway"], D = ["--service", "docs"], scopes = (s: string) => ["--scopes", s, ...G];
  const ok = async (...a: string[]) => { const r = await pso(root, ...a); assert.equal(r.code, 0, `pso ${a.join(" ")}\n${r.out}${r.err}`); };
  assert.equal((await pso(base, "create", "workspace", name)).code, 0);
  await ok("create", "service", "docs", "--template", "empty"); await ok("create", "orchestrator", "gateway", "--runtime", framework);
  await ok("storage:enable", "s3", "--bucket", "pso-files", "--region", "us-east-1", ...D); await ok("dispatch:install", "redis", ...D); await ok("channels:enable", ...D);
  await ok("make:files", "document", "--mime", "application/pdf", "--route", "/documents", "--ext", ".pdf", "--max-size", "1MB", ...D);
  await ok("make:module", "employees", ...G); await ok("make:controller", "employees", ...G);
  await ok("make:dto", "employees", "upload-document", "--fields", "title:string,document:file:mime=application/pdf:size=1MB:ext=.pdf", ...G);
  await ok("make:route", "employees", "upload", "--method", "POST", "--path", "/documents", "--upstream", "docs", "--dto", "upload-document", ...scopes("document:write"));
  await ok("make:route", "employees", "download", "--method", "GET", "--path", "/documents/:fileId", "--upstream", "docs", "--download", "--max-download", "5MB", ...scopes("document:read"));
  await ok("dispatch:install", "redis", ...G); await ok("make:dispatch-event", "documents.approved", "--fields", "employeeId:string,document:string", ...G); await ok("make:dispatch-handler", "documents.approved", ...G);
  await ok("channels:enable", ...G); await ok("make:channel", "employees", "employee", "--pattern", "employee.{employeeId}", "--publisher", "docs", ...G);
  await ok("make:dto", "employees", "approval", "--fields", "employeeId:string,document:string", ...G);
  await ok("make:route", "employees", "approve", "--method", "POST", "--path", "/approvals", "--dto", "approval", ...scopes("employees:write"));
  // the lines a developer writes
  const edit = (f: string, ...p: Array<[string | RegExp, string]>) => { let t = readFileSync(f, "utf8"); for (const [a, b] of p) { const n = t.replace(a, () => b); assert.notEqual(n, t, `${f}: ${String(a)}`); t = n; } writeFileSync(f, t); };
  const src = join(root, "orchestrators", "gateway", "src"), employees = join(src, "modules", "employees");
  edit(join(employees, "channels", "employee-access.ts"), ["void resource;\n    return user !== null && false;", "return user?.subject === resource.employeeId;"]);
  edit(join(employees, "controllers", "employees.controller.ts"), [/constructor\(/, "constructor(private readonly dispatch: Dispatch, "], [/ {4}\/\/ TODO: implement approve\n {4}return \{\};/, `    await this.dispatch.publish("documents.approved", { ...body });\n    return { accepted: true };`],
    [/^/, `import { Dispatch } from "@pso/dispatch";\n`], [/"\/employees\/documents"/, `"/documents"`], [/["`]\/employees\/documents\/:fileId["`]/, `"/documents/:fileId"`]);
  edit(join(src, "dispatch", "documents", "documents-approved.consumer.ts"), [/^/, `import { ChannelPublisher } from "@pso/channels";\n`], [/(export class \w+ \{)/, "export class DocumentsApprovedConsumer {\n  constructor(private readonly channels: ChannelPublisher) {}"],
    [/void payload; void ctx;/, `void ctx;\n    await this.channels.publish(\`employee.\${String(payload["employeeId"])}\`, "document.approved", { document: payload["document"] });`]);
  edit(join(root, "services", "docs", "src/main/java/com/pso/docs/application/rest/DocumentFilesController.java"), [/import com\.pso\.spring\.storage\.PsoStorageService;/, "import com.pso.spring.channels.PsoChannelPublisher;\nimport com.pso.spring.storage.PsoStorageService;"],
    [/private final PsoProperties props;\n/, "private final PsoProperties props;\n    private final PsoChannelPublisher channels;\n"], [/PsoProperties props\) \{/, "PsoProperties props, PsoChannelPublisher channels) {\n        this.channels = channels;"],
    [/ {8}return ResponseEntity\.status\(201\)/, `        channels.publish("employee." + caller.subject(), "document.stored", Map.of("document", stored.view().id()));\n        return ResponseEntity.status(201)`]);
  await ok("validate"); await ok("channels:validate", ...G); await ok("dispatch:validate"); await ok("storage:validate", ...D); await ok("docker:init", "--vendor");
  return root;
}

// ------------------------------------------------------------------ a pod outside the namespace: what an Ingress controller and the browsers behind it would be
interface Answer { status: number; type: string; text: string; sha: string; headers: Record<string, string>; ms: number }
interface Call { method?: string; path: string; token?: string | undefined; json?: unknown; file?: { data: string; fields?: Record<string, string> } }
interface Line { i: number; type?: string; payload?: { document: string }; on?: boolean; error?: string; http?: number }
// a new connection per call (every replica answers), kept alive as a browser does: with "connection: close" Node hangs up on a refused upload before the client reads the answer
const ASK = `const {createHash}=require("crypto"),http=require("http"),base=process.argv[1],out=[];
(async()=>{for(const c of JSON.parse(require("fs").readFileSync(0,"utf8"))){
  const h={...(c.token?{authorization:"Bearer "+c.token}:{})};let body;
  if(c.json){h["content-type"]="application/json";body=JSON.stringify(c.json)}
  if(c.file){body=new FormData();body.set("title","Invoice");for(const [a,b] of Object.entries(c.file.fields??{}))body.set(a,b);body.set("document",new Blob([Buffer.from(c.file.data,"base64")],{type:"application/pdf"}),"Fatura de março.pdf");const f=new Response(body);h["content-type"]=f.headers.get("content-type");body=Buffer.from(await f.arrayBuffer())}
  if(body)h["content-length"]=Buffer.byteLength(body);
  const t=Date.now(),agent=new http.Agent({keepAlive:true});
  try{const [r,b]=await new Promise((ok,no)=>{const q=http.request(base+c.path,{method:c.method??"GET",headers:h,agent,signal:AbortSignal.timeout(20000)},(r)=>{const p=[];r.on("data",(d)=>p.push(d)).on("end",()=>ok([r,Buffer.concat(p)])).on("error",no)});q.on("error",no);q.end(body)});out.push({status:r.statusCode,type:r.headers["content-type"]??"",text:b.subarray(0,1500).toString(),sha:createHash("sha256").update(b).digest("hex"),headers:r.headers,ms:Date.now()-t})}
  catch(e){out.push({status:0,type:"",text:String(e.code??e.message),sha:"",headers:{},ms:Date.now()-t})}
  agent.destroy();
}console.log(JSON.stringify(out))})()`;
const TABS = `const WS=require("ws"),{url,origin,tabs}=JSON.parse(process.argv[1]),say=(o)=>console.log(JSON.stringify(o));
class S extends WS{constructor(u,p){super(u,p,{origin});this.on("unexpected-response",(q,r)=>{say({http:r.statusCode});process.exit(0)})}}
import("/client/channels-client.mjs").then(({createPsoChannels})=>tabs.forEach((t,i)=>createPsoChannels({url,allowInsecure:true,getToken:()=>t.token,WebSocketImpl:S,onError:(e)=>say({i,error:e.code})}).subscribe(t.channel,{onEvent:(e)=>say({i,type:e.type,payload:e.payload}),onSubscribed:(y)=>say({i,on:y}),onError:(e)=>say({i,error:e.code})})));
process.stdin.on("end",()=>process.exit(0)).resume()`;
const LOAD = `const http=require("http"),{url,token,sha}=JSON.parse(process.argv[1]),{createHash}=require("crypto");let stop=false,n=0;const bad={},miss=(e)=>{bad[e]=(bad[e]??0)+1};process.stdin.on("end",()=>{stop=true}).resume();
const one=()=>new Promise((d)=>{const r=http.get(url,{agent:false,headers:{authorization:"Bearer "+token},timeout:15000},(x)=>{const h=createHash("sha256");x.on("data",(c)=>h.update(c)).on("end",()=>{if(x.statusCode!==200)miss(x.statusCode);else if(h.digest("hex")!==sha)miss("other bytes");d()}).on("error",(e)=>{miss("cut "+e.code);d()})});r.on("timeout",()=>r.destroy(new Error("timeout")));r.on("error",(e)=>{miss(e.code??e.message);d()})});
console.log("started");Promise.all([0,1].map(async()=>{while(!stop){await one();n++;await new Promise((r)=>setTimeout(r,100))}})).then(()=>console.log(JSON.stringify({n,bad})))`;
const inClient = (script: string, arg: string): ChildProcess => spawn("kubectl", ["--kubeconfig", k.kubeconfig, "--context", k.context, "-n", deps, "exec", "-i", "client", "--", "node", "-e", script, arg], { windowsHide: true });
const problem = (r: Answer, status: number) => { assert.equal(r.status, status, r.text); assert.match(r.type, /application\/problem\+json/); assert.equal((JSON.parse(r.text) as { status: number }).status, status); };

function shop(ns: string) {
  const url = `gateway.${ns}.svc:3000`, open: ChildProcess[] = [];
  const ask = (...calls: Call[]): Answer[] => JSON.parse(k.kubectl(["-n", deps, "exec", "-i", "client", "--", "node", "-e", ASK, `http://${url}`], JSON.stringify(calls))) as Answer[];
  const kc = (...a: string[]) => k.kubectl(["-n", ns, ...a]);
  const pods = (name: string) => (JSON.parse(kc("get", "pods", "-l", `app.kubernetes.io/name=${name}`, "-o", "json")) as { items: Array<{ metadata: { name: string; deletionTimestamp?: string }; status: { containerStatuses?: Array<{ ready: boolean; restartCount: number }> } }> }).items.filter((p) => !p.metadata.deletionTimestamp);
  const ready = (name: string) => pods(name).filter((p) => p.status.containerStatuses?.[0]?.ready).map((p) => p.metadata.name).sort();
  const tabs = (list: Array<{ token: string; channel: string }>, origin = ORIGIN) => {
    const p = inClient(TABS, JSON.stringify({ url: `ws://${url}/channels`, origin, tabs: list })), lines: Line[] = []; let rest = "", err = "";
    open.push(p); p.stderr!.on("data", (d) => (err += d));
    p.stdout!.on("data", (d) => { rest += d; const parts = rest.split("\n"); rest = parts.pop()!; for (const l of parts) if (l.startsWith("{")) lines.push(JSON.parse(l) as Line); });
    return { lines, err: () => err, count: (i: number, document: string) => lines.filter((l) => l.i === i && l.payload?.document === document).length, close: () => p.stdin!.end() };
  };
  const connections = (pod: string) => Number(kc("exec", pod, "--", "node", "-e", "let n=0;for(const x of ['tcp','tcp6'])try{for(const l of require('fs').readFileSync('/proc/net/'+x,'utf8').split('\\n').slice(1)){const c=l.trim().split(/\\s+/);if(c[3]==='01'&&parseInt((c[1]||'').split(':')[1],16)===Number(process.env.PORT||3000))n++}}catch{}console.log(n)"));
  const logs = (name: string) => k.try(["-n", ns, "logs", "-l", `app.kubernetes.io/name=${name}`, "--tail=30"]).stdout;
  return { url, ask, kc, pods, ready, tabs, connections, logs, close: () => { for (const p of open) p.stdin!.end(); } };
}
type Shop = ReturnType<typeof shop>;
type Tabs = ReturnType<Shop["tabs"]>;
const COUNT = 12, every = [...Array(COUNT).keys()], PDF = Buffer.concat([Buffer.from("%PDF-1.7\n"), randomBytes(400_000), Buffer.from("\n%%EOF\n")]), DATA = PDF.toString("base64");
const approve = (t: string, document: string): Call => ({ method: "POST", path: "/employees/approvals", token: t, json: { employeeId: "ana", document } });
const upload = (t: string | undefined, data = DATA, fields = {}): Call => ({ method: "POST", path: "/employees/documents", token: t, file: { data, fields } });
/** Tabs reconnect by themselves: from some moment on, an event reaches each of them once. */
const settled = (s: Shop, t: Tabs, ana: string) => until("an event reaches every tab again", async () => { const v = `again-${hex(3)}`; if (s.ask(approve(ana, v))[0]!.status !== 201) return false; await sleep(1200); return every.every((i) => t.count(i, v) === 1); }, 90_000);

/** Everything a browser sees, whichever way the application was published. Returns a stored file and the open tabs. */
async function contract(s: Shop): Promise<{ id: string; ana: string; tabs: Tabs }> {
  const ana = await token("ana", "document:read document:write employees:write"), eva = await token("eva", "document:read");
  const refused = s.ask(upload(undefined), upload(eva), upload(ana, Buffer.from("MZ".repeat(300)).toString("base64")), upload(ana, DATA, { admin: "true" }), upload(ana, Buffer.concat([PDF, Buffer.alloc(800_000, 97)]).toString("base64")),
    { path: "/employees/documents/f_AAAAAAAAAAAAAAAAAAAAAA", token: ana }, approve(eva, "x"), { method: "POST", path: "/employees/approvals", token: ana, json: { employeeId: "ana", document: "x", admin: true } });
  [401, 403, 400, 400, 413, 404, 403, 400].forEach((status, i) => problem(refused[i]!, status));
  // browsers: the tabs are spread over the two replicas, and each caller only sees their own channel
  const mine = s.tabs(every.map(() => ({ token: ana, channel: "employee.ana" }))), hers = s.tabs([{ token: eva, channel: "employee.eva" }, { token: eva, channel: "employee.ana" }]), foreign = s.tabs([{ token: ana, channel: "employee.ana" }], "https://evil.example");
  await until("every tab subscribes", () => mine.lines.filter((l) => l.on).length === COUNT).catch((e) => { throw new Error(`${(e as Error).message} ${JSON.stringify(mine.lines)} ${mine.err()}`); });
  await until("eva is answered", () => hers.lines.some((l) => l.i === 0 && l.on) && hers.lines.some((l) => l.i === 1 && l.error === "PSO_CHANNEL_FORBIDDEN"));
  await until("a page of another site is refused", () => foreign.lines.some((l) => l.http === 403)); assert.ok(!foreign.lines.some((l) => l.on));
  const spread = s.ready("gateway").map(s.connections); assert.equal(spread.length, 2); assert.ok(spread.every((n) => n > 0), `connections per replica: ${spread.join(", ")}`);
  // the file: orchestrator -> service over TLS -> store; the service announces it through the broker, one replica receives it, the bus tells the other
  const up = s.ask(upload(ana))[0]!; assert.equal(up.status, 201, `${up.text}\n${s.logs("docs")}`);
  const file = JSON.parse(up.text) as { id: string; checksumSha256: string; filename: string }; assert.deepEqual([file.checksumSha256, file.filename], [sha(PDF), "Fatura de março.pdf"]);
  const get = (t: string): Call => ({ path: `/employees/documents/${file.id}`, token: t }), down = s.ask(...Array.from({ length: 8 }, () => get(ana)), get(eva)); // eight connections: every pair of replicas serves it
  for (const r of down.slice(0, 8)) { assert.equal(r.status, 200, r.text); assert.equal(r.sha, sha(PDF)); assert.match(r.headers["content-disposition"] ?? "", /^attachment/); assert.match(r.headers["x-content-type-options"] ?? "", /nosniff/); }
  assert.ok([403, 404].includes(down[8]!.status), down[8]!.text);
  const approved = Array.from({ length: 10 }, (_v, i) => `f${i}-${hex(2)}`), want = [file.id, ...approved];
  for (const r of s.ask(...approved.map((d) => approve(ana, d)))) assert.equal(r.status, 201, r.text);
  await until("every event reaches every tab", () => every.every((i) => want.every((d) => mine.count(i, d) >= 1))).catch((e) => { throw new Error(`${(e as Error).message}\n${every.map((i) => want.map((d) => mine.count(i, d)).join("")).join("\n")}\n${s.logs("docs")}\n${s.logs("gateway")}`); });
  await sleep(800); assert.ok(every.every((i) => want.every((d) => mine.count(i, d) === 1)), "each event reaches each tab once"); assert.ok(!hers.lines.some((l) => l.type), "eva received nothing"); hers.close();
  assert.ok(s.ready("gateway").every((p) => s.kc("exec", p, "--", "sh", "-c", "ls /tmp | grep -c pso-upload || true").trim() === "0"), "no upload is left in the temporary folder");
  return { id: file.id, ana, tabs: mine };
}

const T = "/run/pso/tls", jwt = { PSO_JWT_ISSUER: "https://idp.test", PSO_JWT_AUDIENCE: "shop", PSO_JWT_JWKS_URI: `https://idp.${deps}.svc:8443/jwks.json`, PSO_JWT_ALGORITHMS: "ES256" };
const idp = { PSO_JWT_JWKS_PRIVATE_HOSTS: `idp.${deps}.svc:8443`, PSO_JWT_JWKS_TRUSTED_HOSTS: `idp.${deps}.svc`, PSO_JWT_JWKS_CA_FILE: `${T}/ca.crt` };
const redisUrl = (db: number) => `rediss://:${secrets["redis-password"]}@redis.${deps}.svc:6380/${db}`;
const events = { PSO_DISPATCH_ENABLED: "true", PSO_DISPATCH_TRUST_MODE: "required" };
const docsEnv = { ...events, SPRING_PROFILES_ACTIVE: "prod", PSO_RATE_LIMIT_PER_MINUTE: "6000", SERVER_SSL_CERTIFICATE: `file:${T}/tls.crt`, SERVER_SSL_CERTIFICATE_PRIVATE_KEY: `file:${T}/tls.key` };
const gatewayEnv = { ...events, NODE_EXTRA_CA_CERTS: `${T}/ca.crt`, PSO_UPSTREAM_DOCS_TLS: "true", PSO_UPSTREAM_DOCS_TLS_CA_FILE: `${T}/ca.crt`, PSO_CHANNELS_BUS: "redis", PSO_CHANNELS_ALLOWED_ORIGINS: ORIGIN, RATE_LIMIT_PER_MINUTE: "6000" };
/** environment variable -> secret */
const docsSecrets = { REDIS_URL: "redis-url", PSO_DISPATCH_SIGNING_KEY: "docs-signing", PSO_DISPATCH_TRUST_KEY_GATEWAY: "gateway-signing" };
const gatewaySecrets = { REDIS_URL: "redis-url", PSO_CHANNELS_REDIS_URL: "redis-url", PSO_CHANNELS_BUS_SECRET: "bus-secret", PSO_DISPATCH_SIGNING_KEY: "gateway-signing", PSO_DISPATCH_TRUST_KEY_GATEWAY: "gateway-signing", PSO_DISPATCH_TRUST_KEY_DOCS: "docs-signing" };
/** `PUT /<bucket>` with an AWS signature: what an administrator does once. */
const MAKE_BUCKET = `const c=require("crypto"),[k,s,h]=process.argv.slice(1),d=new Date().toISOString().replace(/[-:]|\\.\\d+/g,""),day=d.slice(0,8),hm=(a,b)=>c.createHmac("sha256",a).update(b).digest(),dig=(x)=>c.createHash("sha256").update(x).digest("hex"),e=dig(""),names="host;x-amz-content-sha256;x-amz-date";
const q=["PUT","/pso-files","","host:"+h+":9000","x-amz-content-sha256:"+e,"x-amz-date:"+d,"",names,e].join("\\n"),scope=day+"/us-east-1/s3/aws4_request",sig=c.createHmac("sha256",hm(hm(hm(hm("AWS4"+s,day),"us-east-1"),"s3"),"aws4_request")).update(["AWS4-HMAC-SHA256",d,scope,dig(q)].join("\\n")).digest("hex");
require("https").request({host:h,port:9000,path:"/pso-files",method:"PUT",ca:require("fs").readFileSync("/client/ca.crt"),headers:{"x-amz-date":d,"x-amz-content-sha256":e,authorization:"AWS4-HMAC-SHA256 Credential="+k+"/"+scope+", SignedHeaders="+names+", Signature="+sig}},(r)=>{let b="";r.on("data",(x)=>b+=x).on("end",()=>{if(r.statusCode!==200){console.error(r.statusCode,b);process.exit(1)}})}).end()`;

before(async () => {
  if (skip) return;
  ca = createDevCertificate({ commonName: "test CA", ca: true, notAfter: new Date(Date.now() + 864e5) } as never);
  for (const f of frameworks) roots[f] = await workspace(f);
  await k.start(); reg = `${k.registryHost}/msg`;
  const push = (tag: string) => /digest: (sha256:[0-9a-f]{64})/.exec(must(sh("docker", ["push", tag]), `push ${tag}`))![1]!;
  const build = (name: string, dir: string, tag = TAG) => new Promise<void>((ok, no) => { const p = spawn("docker", ["build", "-q", "-t", `${reg}/${name}:${tag}`, dir], { windowsHide: true }); let e = ""; p.stderr.on("data", (d) => (e += d)); p.on("close", (c) => (c === 0 ? ok() : no(new Error(`docker build ${name}: ${e.slice(-3000)}`)))); });
  const derived = (name: string, ...lines: string[]) => { const d = join(base, name); mkdirSync(d); writeFileSync(join(d, "ca.crt"), ca.certPem); writeFileSync(join(d, "Dockerfile"), lines.join("\n") + "\n"); return d; };
  await Promise.all([build("docs-plain", join(roots["nestjs"]!, "services", "docs")), ...frameworks.map((f) => build(`${f}/gateway`, join(roots[f]!, "orchestrators", "gateway")))]);
  // the file store and Redis use a private authority: the image of the service trusts it (the JVM takes no PEM file for them)
  await build("docs", derived("docs-ca", `FROM ${reg}/docs-plain:${TAG}`, "USER root", "COPY --chmod=0444 ca.crt /app/shop-ca.crt", "RUN keytool -importcert -noprompt -cacerts -storepass changeit -alias shop -file /app/shop-ca.crt", "USER 10001"));
  await Promise.all(frameworks.map((f) => build(`${f}/gateway`, derived(`${f}-v2`, `FROM ${reg}/${f}/gateway:${TAG}`, "LABEL release=v2"), "2.0.0")));
  images["docs"] = `${reg}/docs@${push(`${reg}/docs:${TAG}`)}`;
  for (const f of frameworks) {
    images[f] = `${reg}/${f}/gateway@${push(`${reg}/${f}/gateway:${TAG}`)}`; images[`${f}-v2`] = `${reg}/${f}/gateway@${push(`${reg}/${f}/gateway:2.0.0`)}`;
    must(sh("docker", ["tag", `${reg}/docs:${TAG}`, `${reg}/${f}/docs:${TAG}`]), "docker tag"); push(`${reg}/${f}/docs:${TAG}`);
  }
  for (const [from, to] of [["redis:7-alpine", "redis"], ["node:24-alpine", "node"], [S3_IMAGE, "s3"]] as const) {
    if (sh("docker", ["image", "inspect", from]).status !== 0) must(sh("docker", ["pull", "-q", from]), `docker pull ${from}`);
    must(sh("docker", ["tag", from, `${reg}/${to}:1`]), "docker tag"); push(`${reg}/${to}:1`);
  }
  // what the cluster already has: Redis over TLS with a password, an identity provider, a file store, and a client
  k.kubectl(["create", "namespace", deps]); for (let i = 0; i < 60 && k.try(["-n", deps, "get", "serviceaccount", "default"]).status !== 0; i++) await sleep(500);
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  const deployment = (name: string, port: number, container: object, items?: object[], volumes: object[] = []) => [
    { apiVersion: "apps/v1", kind: "Deployment", metadata: { name, namespace: deps }, spec: { selector: { matchLabels: { app: name } }, template: { metadata: { labels: { app: name } }, spec: { terminationGracePeriodSeconds: 1, containers: [{ name, volumeMounts: [{ name: "tls", mountPath: "/tls" }], readinessProbe: { tcpSocket: { port }, periodSeconds: 1 }, ...container }], volumes: [{ name: "tls", secret: { secretName: `${name}-tls`, ...(items ? { items } : {}) } }, ...volumes] } } } },
    { apiVersion: "v1", kind: "Service", metadata: { name, namespace: deps }, spec: { selector: { app: name }, ports: [{ port }] } }];
  apply(...["idp", "redis", "s3"].map((n) => secret(deps, `${n}-tls`, certificate([`${n}.${deps}.svc`]))),
    { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "client", namespace: deps }, data: { "channels-client.mjs": readFileSync(join(import.meta.dirname, "../../channels-client/dist/index.js"), "utf8"), "ca.crt": ca.certPem } },
    ...deployment("redis", 6380, { image: `${reg}/redis:1`, command: ["redis-server", "--port", "0", "--tls-port", "6380", "--tls-cert-file", "/tls/tls.crt", "--tls-key-file", "/tls/tls.key", "--tls-ca-cert-file", "/tls/ca.crt", "--tls-auth-clients", "no", "--requirepass", secrets["redis-password"], "--appendonly", "yes", "--dir", "/data"], volumeMounts: [{ name: "tls", mountPath: "/tls" }, { name: "data", mountPath: "/data" }] }, undefined, [{ name: "data", persistentVolumeClaim: { claimName: "redis-data" } }]),
    { apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: { name: "redis-data", namespace: deps }, spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "1Gi" } } } }, // Redis keeps its data, as in production
    ...deployment("idp", 8443, { image: `${reg}/node:1`, env: envList({ JWKS: JSON.stringify({ keys: [jwk] }) }), command: ["node", "-e", `const f=require("fs");require("https").createServer({cert:f.readFileSync("/tls/tls.crt"),key:f.readFileSync("/tls/tls.key")},(q,r)=>{r.writeHead(200,{"content-type":"application/json"});r.end(process.env.JWKS)}).listen(8443)`] }),
    ...deployment("s3", 9000, { image: `${reg}/s3:1`, env: envList({ RUSTFS_ACCESS_KEY: secrets["s3-key"], RUSTFS_SECRET_KEY: secrets["s3-secret"], RUSTFS_TLS_PATH: "/tls", RUSTFS_VOLUMES: "/data" }) }, [{ key: "tls.crt", path: "rustfs_cert.pem" }, { key: "tls.key", path: "rustfs_key.pem" }]),
    { apiVersion: "v1", kind: "Pod", metadata: { name: "client", namespace: deps }, spec: { terminationGracePeriodSeconds: 1, containers: [{ name: "client", image: images["fastify"], workingDir: "/app", command: ["sleep", "14400"], volumeMounts: [{ name: "client", mountPath: "/client" }] }], volumes: [{ name: "client", configMap: { name: "client" } }] } });
  for (const d of ["redis", "idp", "s3"]) k.kubectl(["-n", deps, "rollout", "status", `deploy/${d}`, "--timeout=180s"]);
  k.kubectl(["-n", deps, "wait", "--for=condition=Ready", "pod/client", "--timeout=300s"]);
  let made: ReturnType<typeof sh> | undefined; // the cluster connects the name of a Service to its pod a moment later
  await until("the bucket", () => (made = k.try(["-n", deps, "exec", "client", "--", "node", "-e", MAKE_BUCKET, secrets["s3-key"], secrets["s3-secret"], `s3.${deps}.svc`])).status === 0).catch((e) => { throw new Error(`${(e as Error).message}: ${made?.stderr}`); });
}, { timeout: 40 * 60_000 });
after(() => {
  setCloudFactory(() => new Cloud()); setInput(defaultInput);
  if (!skip) { if (reuse && !process.env["PSO_K8S_E2E_KEEP"]) k.try(["delete", "namespace", deps, "--wait=false", "--ignore-not-found"]); k.stop(); }
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
});

for (const [n, framework] of frameworks.entries()) {
  test(`${framework}, generated manifests: files on a persistent volume, events and channels across two replicas; pods replaced; Redis away and back`, { skip, timeout: 900_000 }, async () => {
    const ns = `msg-${k.id}-${framework}-a`, root = roots[framework]!, s = shop(ns), ok = async (...a: string[]) => { const r = await pso(root, ...a); assert.equal(r.code, 0, r.out + r.err); };
    await ok("deploy:init", "--target", "kubernetes", "--registry", `${reg}/${framework}`, "--tag", TAG); await ok("deploy:validate", "--target", "kubernetes");
    const overlay = join(root, "deploy", "overlay"); mkdirSync(overlay);
    const from = (m: Record<string, string>) => Object.entries(m).map(([name, key]) => ({ name, valueFrom: { secretKeyRef: { name: "app", key } } })), https = { httpGet: { scheme: "HTTPS" } };
    const patch = (name: string, env: object[], container: object = {}, mounts: object[] = [], volumes: object[] = [], pod: object = {}) => ({ patch: JSON.stringify({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name, namespace: "pso" }, spec: { template: { spec: { ...pod, containers: [{ name, env: [...env, ...envList(idp)], volumeMounts: [{ name: "tls", mountPath: T, readOnly: true }, ...mounts], ...container }], volumes: [{ name: "tls", secret: { secretName: `${name}-tls` } }, ...volumes] } } } }) });
    writeFileSync(join(overlay, "kustomization.yaml"), JSON.stringify({ apiVersion: "kustomize.config.k8s.io/v1beta1", kind: "Kustomization", namespace: ns, resources: ["namespace", "gateway", "docs"].map((f) => `../kubernetes/${f}.yaml`),
      configMapGenerator: [{ name: "pso-jwt", literals: Object.entries(jwt).map(([a, b]) => `${a}=${b}`) }], generatorOptions: { disableNameSuffixHash: true }, patches: [
        patch("gateway", [...envList(gatewayEnv), ...from(gatewaySecrets)]),
        patch("docs", [...envList({ ...docsEnv, PSO_STORAGE_PROVIDER: "local", PSO_STORAGE_LOCAL_ROOT: "/var/lib/pso-files/data" }), ...from(docsSecrets)], { readinessProbe: https, livenessProbe: https, resources: { limits: { memory: "768Mi" } } }, [{ name: "files", mountPath: "/var/lib/pso-files" }], [{ name: "files", persistentVolumeClaim: { claimName: "docs-files" } }], { securityContext: { fsGroup: 10001 } })] }));
    k.kubectl(["create", "namespace", ns]);
    apply(secret(ns, "gateway-tls", { "ca.crt": ca.certPem }), secret(ns, "docs-tls", certificate(["docs"])), secret(ns, "app", { ...secrets, "redis-url": redisUrl(n * 2) }), { apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: { name: "docs-files", namespace: ns }, spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "1Gi" } } } });
    k.kubectl(["apply", "-f", "-"], must(sh("kubectl", ["kustomize", "--load-restrictor", "LoadRestrictionsNone", overlay]), "kubectl kustomize"));
    try {
      for (const d of ["docs", "gateway"]) { const r = k.try(["-n", ns, "rollout", "status", `deploy/${d}`, "--timeout=240s"]); assert.equal(r.status, 0, r.stderr + s.logs(d)); }
      const { id, ana, tabs } = await contract(s), file: Call = { path: `/employees/documents/${id}`, token: ana };
      // new pods of the service read the same volume; a replica of the orchestrator goes away and its tabs move to the other one
      s.kc("delete", "pod", "-l", "app.kubernetes.io/name=docs"); s.kc("rollout", "status", "deploy/docs", "--timeout=240s"); await until("the file is still there", () => s.ask(file, file, file).every((r) => r.status === 200 && r.sha === sha(PDF)), 60_000);
      s.kc("delete", "pod", s.ready("gateway")[0]!); await settled(s, tabs, ana); s.kc("rollout", "status", "deploy/gateway", "--timeout=120s");
      // Redis stops: 503 in time, saying whether the event was sent; no container is restarted for it; everything returns by itself
      const restarts = () => s.pods("gateway").reduce((a, p) => a + (p.status.containerStatuses?.[0]?.restartCount ?? 0), 0), before = restarts();
      const scale = (replicas: number) => until("Redis is scaled", () => k.try(["-n", deps, "scale", "deploy/redis", `--replicas=${replicas}`]).status === 0); // a small cluster under load may refuse a command once
      await scale(0); k.kubectl(["-n", deps, "wait", "--for=delete", "pod", "-l", "app=redis", "--timeout=30s"]);
      const [lost, still] = s.ask(approve(ana, "no-redis"), file); problem(lost!, 503); assert.match(lost!.text, /PSO_EVENT_NOT_(SENT|CONFIRMED)/); assert.ok(lost!.ms < 9000, `${lost!.ms} ms`); assert.doesNotMatch(lost!.text, /redis/i); assert.equal(still!.status, 200, still!.text);
      await until("both replicas leave the Service", () => s.ready("gateway").length === 0, 120_000);
      await sleep(75_000); assert.equal(restarts(), before, "an outage of Redis does not restart the orchestrator");
      await scale(1); k.kubectl(["-n", deps, "rollout", "status", "deploy/redis", "--timeout=60s"]);
      await until("both replicas return", () => s.ready("gateway").length === 2, 120_000); await settled(s, tabs, ana);
      if (lost!.text.includes("PSO_EVENT_NOT_SENT")) assert.ok(every.every((i) => tabs.count(i, "no-redis") === 0), "the refused event was not delivered later");
      const log = s.kc("logs", "-l", "app.kubernetes.io/part-of=pso", "--tail=-1", "--prefix"); for (const x of [ana, secrets["redis-password"], secrets["bus-secret"], secrets["docs-signing"]]) assert.ok(!log.includes(x), "no token and no secret in a log");
    } finally { s.close(); if (!process.env["PSO_K8S_E2E_KEEP"]) k.try(["delete", "namespace", ns, "--wait=false"]); k.try(["-n", deps, "scale", "deploy/redis", "--replicas=1"]); }
  });

  test(`${framework}, signed releases through a Kubernetes connection: files in an S3 store, and an update under traffic`, { skip, timeout: 900_000 }, async () => {
    const ns = `msg-${k.id}-${framework}-b`, root = roots[framework]!, s = shop(ns), c = certificate(["docs"]), values: Record<string, string> = { ...secrets, "redis-url": redisUrl(n * 2 + 1), "shop-ca": ca.certPem, "docs-crt": c["tls.crt"], "docs-key": c["tls.key"] };
    k.kubectl(["create", "namespace", ns]);
    const cloud = new Cloud({ store: new LocalStore(mkdtempSync(join(base, "home-"))), creds: new MemoryCredentialProvider() }); setCloudFactory(() => cloud);
    setInput({ ...defaultInput, interactive: false, confirm: async () => false, secret: async (prompt) => { const v = values[/^Value of (.+): $/.exec(prompt)![1]!]; assert.ok(v, prompt); return v; } });
    const run = async (...a: string[]) => { const r = await pso(root, ...a); outputs.push(r.out, r.err); return r; }, ok = async (...a: string[]) => { const r = await run(...a); assert.equal(r.code, 0, `pso ${a.join(" ")}\n${r.out}${r.err}`); };
    const decl = { name: "shop", environment: "production", connection: { provider: "kubernetes", credentials: "prod" }, source: { provider: "artifact", path: "deploy/production.images.json" }, services: [
      { name: "docs", runtime: "java", port: 8081, instances: 2, health: { readyPath: "/actuator/health", scheme: "https", timeoutSeconds: 300 }, shutdownGraceSeconds: 30, resources: { memoryMb: 768 }, files: { [`${T}/tls.crt`]: "docs-crt", [`${T}/tls.key`]: "docs-key", [`${T}/ca.crt`]: "shop-ca" },
        secrets: { ...docsSecrets, AWS_ACCESS_KEY_ID: "s3-key", AWS_SECRET_ACCESS_KEY: "s3-secret" }, env: { ...jwt, ...idp, ...docsEnv, PSO_STORAGE_S3_ENDPOINT: `https://s3.${deps}.svc:9000`, PSO_STORAGE_S3_PATH_STYLE_ACCESS: "true" } },
      { name: "gateway", dependsOn: ["docs"], runtime: "node", port: 3000, instances: 2, route: { path: "/" }, health: { readyPath: "/health/ready", timeoutSeconds: 120 }, shutdownGraceSeconds: 20, files: { [`${T}/ca.crt`]: "shop-ca" }, secrets: gatewaySecrets,
        env: { ...jwt, ...idp, ...gatewayEnv, PSO_UPSTREAM_DOCS: "docs:8081", PSO_UPSTREAM_DOCS_PREFIX: "/docs" } }],
      strategy: { type: "rolling", autoRollback: true, retention: { keep: 5 } } } as unknown as DeploymentDecl;
    mkdirSync(join(root, "deploy"), { recursive: true }); writeFileSync(join(root, "deploy", "production.deployment.pso.ts"), `import { defineDeployment } from "@pso/deploy";\nexport default defineDeployment(${JSON.stringify(decl, null, 2)});\n`);
    const publish = async (image: string, seq: number) => { writeFileSync(join(root, "deploy", "production.images.json"), JSON.stringify({ images: { gateway: images[image], docs: images["docs"] } })); const f = join(base, `${framework}-${seq}.json`); await ok("release:sign", "production", "--signer", "bot", "--sequence", String(seq), "--out", f); const r = await run("release:deploy", "production", "--signed", f, "--yes"); assert.equal(r.code, 0, r.out + r.err); };
    try {
      await ok("connection:add", "prod", "--provider", "kubernetes", "--context", k.context, "--namespace", ns, "--kubeconfig", k.kubeconfig); await ok("signer:generate", "bot");
      const pub = join(base, `${framework}.pub.pem`); writeFileSync(pub, cloud.signers()[0]!.publicKey); await ok("trust:add", "production", "--public-key-file", pub, "--name", "bot", "--yes"); await ok("pipeline:validate", "production");
      for (const name of new Set(["shop-ca", "docs-crt", "docs-key", "s3-key", "s3-secret", ...Object.values(docsSecrets), ...Object.values(gatewaySecrets)])) await ok("environment:secret", "production", name);
      await publish(framework, 1);
      const { id, ana, tabs } = await contract(s), old = s.ready("gateway");
      // an update of both while files are downloaded and browsers are connected
      const p = inClient(LOAD, JSON.stringify({ url: `http://${s.url}/employees/documents/${id}`, token: ana, sha: sha(PDF) })); let out = ""; p.stdout!.on("data", (d) => (out += d)); p.stderr!.on("data", (d) => (out += d)); const closed = new Promise<void>((r) => p.on("close", () => r())); await until("the traffic starts", () => out.includes("started"));
      try { await publish(`${framework}-v2`, 2); s.kc("rollout", "restart", "deploy/docs"); s.kc("rollout", "status", "deploy/docs", "--timeout=300s"); await until("the old pods are gone", () => !s.pods("gateway").some((x) => old.includes(x.metadata.name)), 90_000); await settled(s, tabs, ana); } finally { p.stdin!.end(); await closed; }
      const load = JSON.parse(out.trim().split("\n").at(-1)!) as { n: number; bad: Record<string, number> }; assert.ok(load.n > 100, `${load.n} downloads`); assert.deepEqual(load.bad, {}, JSON.stringify(load));
      const [up, kept] = s.ask(upload(ana), { path: `/employees/documents/${id}`, token: ana }); assert.equal(up!.status, 201, up!.text); assert.equal(kept!.sha, sha(PDF), "a file of the previous release");
      const next = (JSON.parse(up!.text) as { id: string }).id; await until("the new release tells every tab", () => every.every((i) => tabs.count(i, next) === 1));
      // the declaration gives only the readiness path: an outage of Redis takes the orchestrator out of the Service and restarts nothing
      const redis = (replicas: number) => until("Redis is scaled", () => k.try(["-n", deps, "scale", "deploy/redis", `--replicas=${replicas}`]).status === 0);
      try { await redis(0); await until("both replicas leave the Service", () => s.ready("gateway").length === 0, 120_000); await sleep(75_000); } finally { await redis(1); }
      await until("both replicas return", () => s.ready("gateway").length === 2, 120_000);
      assert.equal(s.pods("gateway").reduce((n, x) => n + (x.status.containerStatuses?.[0]?.restartCount ?? 0), 0), 0, "no restart");
      for (const [name, v] of Object.entries(values)) if (name !== "shop-ca" && name !== "docs-crt") assert.ok(!outputs.join("\n").includes(name === "docs-key" ? v.split("\n")[1]! : v), `${name} is never printed`);
    } finally { s.close(); if (!process.env["PSO_K8S_E2E_KEEP"]) k.try(["delete", "namespace", ns, "--wait=false"]); }
  });
}
