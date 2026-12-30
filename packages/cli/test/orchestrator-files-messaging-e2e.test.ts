import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createPsoChannels, type ChannelEvent, type ChannelsError } from "@pso/channels/client";
import { DEFAULT_SETTINGS, DispatchRuntime, EventRegistry, type DispatchAdapter } from "@pso/dispatch";
import { KafkaAdapter } from "@pso/dispatch/kafka";
import { RabbitMqAdapter } from "@pso/dispatch/rabbitmq";
import { RedisStreamsAdapter } from "@pso/dispatch/redis";
import { TestIssuer } from "@pso/testing/security";
import { ownedBroker, dockerAvailable } from "../../../support/scripts/dispatch-brokers.mjs";
import { run } from "../src/main.ts";
import { expectProblem } from "./gw-fixture.ts";
import { killTree, startNode, unusedPort } from "./helpers.ts";

/**
 * A NestJS and a Fastify orchestrator written with the commands of PSO, compiled and started as their container starts them
 * (node dist/main.js), in front of a real Spring Boot service that stores files, with a real broker (Redis, RabbitMQ and Kafka, one container for
 * each test) and the browser client.
 * Without a JDK, the compiled Java tests (`./mvnw -pl pso-integration-tests test-compile`) or Docker it is skipped, never passed silently.
 */
const repo = join(import.meta.dirname, "..", "..", ".."), target = join(repo, "dependency/java/pso-integration-tests/target");
const missing = !existsSync(join(target, "test-classes/com/pso/it/docs/DocsApp.class")) || !existsSync(join(target, "it-classpath.txt")) ? "the Java integration tests are not compiled" : !dockerAvailable() ? "no Docker engine" : false;
const issuer = new TestIssuer({ audience: "pso-api" });
const PDF = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from("invoice line ".repeat(20_000)), Buffer.from("\n%%EOF\n")]);
const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
const until = async (what: string, f: () => boolean, ms = 20_000): Promise<void> => { for (const end = Date.now() + ms; Date.now() < end;) { if (f()) return; await new Promise((r) => setTimeout(r, 25)); } assert.fail(`not reached in time: ${what}`); };

let base: string, root: string, spring: ChildProcess, springPort: number, springLogs = "";
async function pso(...args: string[]): Promise<void> {
  let out = "";
  const code = await run(args, root ?? base, (s) => { out += `${s}\n`; }, (s) => { out += `${s}\n`; });
  assert.equal(code, 0, `pso ${args.join(" ")}\n${out}`);
}
const edit = (file: string, pairs: Array<[string | RegExp, string]>): void => { let t = readFileSync(file, "utf8"); for (const [a, b] of pairs) { const n = t.replace(a, () => b); assert.notEqual(n, t, `${file}: ${String(a)}`); t = n; } writeFileSync(file, t); };

before(async () => {
  if (missing) return;
  base = mkdtempSync(join(tmpdir(), "pso-files-e2e-"));
  await issuer.serve();
  springPort = await unusedPort();
  const e = issuer.env();
  spring = spawn("java", ["-cp", `${join(target, "test-classes")}${delimiter}${readFileSync(join(target, "it-classpath.txt"), "utf8").trim()}`, "com.pso.it.docs.DocsApp", `--server.port=${springPort}`, "--pso.service.name=hr",
    "--pso.limits.multipart.enabled=true", "--pso.limits.multipart.max-file-size=2MB", "--pso.limits.multipart.max-request-size=3MB", "--pso.storage.provider=local", `--pso.storage.local.root=${join(base, "data")}`, "--pso.storage.upload.max-size=2MB",
    `--pso.security.jwt.jwks-uri=${e["PSO_JWT_JWKS_URI"]}`, `--pso.security.jwt.issuer=${e["PSO_JWT_ISSUER"]}`, "--pso.security.jwt.audience=pso-api", `--pso.security.jwt.algorithms=${e["PSO_JWT_ALGORITHMS"]}`], { stdio: ["ignore", "pipe", "pipe"] });
  for (const s of [spring.stdout!, spring.stderr!]) s.on("data", (d: Buffer) => { springLogs += d; });
  await pso("create", "workspace", "shop");
  root = join(base, "shop");
  await pso("create", "service", "hr", "--template", "empty", "--db", "postgres");
  await until("the Spring service", () => /Started DocsApp/.test(springLogs) || spring.exitCode !== null, 90_000);
  assert.match(springLogs, /Started DocsApp/, springLogs.slice(-3000));
});
after(async () => { if (spring) killTree(spring); if (!missing) await issuer.close(); if (base) rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); });

/** The other service of the workspace on the same broker, and the setting that gives the orchestrator its address. */
const BROKERS = {
  redis: { setting: "PSO_DISPATCH_REDIS_URL", adapter: (url: string): DispatchAdapter => new RedisStreamsAdapter({ url, maxLength: 1000, minIdleMs: 60_000, blockMs: 300, streamCreation: "auto" }) },
  rabbitmq: { setting: "PSO_DISPATCH_RABBITMQ_URL", adapter: (url: string): DispatchAdapter => new RabbitMqAdapter({ url, exchangePrefix: "pso." }) },
  kafka: { setting: "PSO_DISPATCH_KAFKA_BROKERS", adapter: (url: string): DispatchAdapter => new KafkaAdapter({ brokers: [url], clientId: "hr", topicCreation: "auto", partitions: 1, replicationFactor: 1, ssl: false }) },
};

for (const provider of ["redis", "rabbitmq", "kafka"] as const) for (const runtime of ["nestjs", "fastify"] as const) test(`${runtime} with ${provider}: a file goes to the Spring service and back, an event goes through the broker, and the browser is told`, { skip: missing, timeout: 240_000 }, async () => {
  const name = `${runtime}-${provider}`, on = ["--service", name], dir = join(root, "orchestrators", name), employees = join(dir, "src/modules/employees"), secured = (scope: string): string[] => ["--scopes", scope, ...on];
  await pso("create", "orchestrator", name, "--runtime", runtime);
  await pso("make:module", "employees", ...on);
  await pso("make:controller", "employees", ...on);
  await pso("make:dto", "employees", "upload-document", "--fields", "title:string,document:file:mime=application/pdf:size=1MB:ext=.pdf", ...on);
  await pso("make:route", "employees", "upload", "--method", "POST", "--path", "/:id/documents", "--upstream", "hr", "--dto", "upload-document", ...secured("documents:write"));
  await pso("make:route", "employees", "download", "--method", "GET", "--path", "/:id/documents/:fileId", "--upstream", "hr", "--download", "--max-download", "5MB", ...secured("documents:read"));
  await pso("dispatch:install", provider, ...on);
  await pso("make:dispatch-event", "documents.approved", "--fields", "employeeId:string,document:string", ...on);
  await pso("make:dispatch-handler", "documents.approved", ...on);
  await pso("channels:enable", ...on);
  await pso("make:channel", "employees", "employee", "--pattern", "employee.{employeeId}", "--publisher", "hr", ...on);
  await pso("make:dto", "employees", "approval", "--fields", "employeeId:string,document:string", ...on);
  await pso("make:route", "employees", "approve", "--method", "POST", "--path", "/approvals", "--dto", "approval", ...secured("documents:write"));
  // what the developer writes: the rule of the channel, the event the action publishes and what its consumer does
  edit(join(employees, "channels/employee-access.ts"), [["void resource;\n    return user !== null && false;", "return user?.subject === resource.employeeId;"]]);
  const controller = join(employees, "controllers/employees.controller.ts");
  edit(controller, [[/constructor\(/, "constructor(private readonly dispatch: Dispatch, "], [/ {4}\/\/ TODO: implement approve\n {4}return \{\};/, `    await this.dispatch.publish("documents.approved", { ...body });\n    return { accepted: true };`], [/^/, `import { Dispatch } from "@pso/dispatch";\n`]]);
  edit(join(dir, "src/dispatch/documents/documents-approved.consumer.ts"), [[/^/, `import { ChannelPublisher } from "@pso/channels";\n`], [/(export class \w+ \{)/, "export class DocumentsApprovedConsumer {\n  constructor(private readonly channels: ChannelPublisher) {}"], [/void payload; void ctx;/, `void ctx;\n    await this.channels.publish(\`employee.\${String(payload["employeeId"])}\`, "document.approved", { document: payload["document"] });`]]);
  await pso("validate"); await pso("channels:validate", ...on); await pso("dispatch:validate");
  symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "junction");
  const tsc = spawnSync(process.execPath, [join(repo, "node_modules/typescript/bin/tsc"), "-p", "."], { cwd: dir, encoding: "utf8" });
  assert.equal(tsc.status, 0, tsc.stdout);

  const port = await unusedPort(), tmp = join(base, `tmp-${name}`); mkdirSync(tmp);
  const broker = await ownedBroker(provider) as { url: string; remove(): void };
  try {
  const app = await startNode(dir, { ...issuer.env(), PSO_ENV: "development", PORT: String(port), PSO_UPSTREAM_HR: `127.0.0.1:${springPort}`, PSO_UPSTREAM_HR_PREFIX: "/hr", PSO_DISPATCH_ENABLED: "true", [BROKERS[provider].setting]: broker.url, TEMP: tmp, TMP: tmp, TMPDIR: tmp });
  const url = `http://127.0.0.1:${port}`, clients: Array<{ close(): void }> = [], adapter = BROKERS[provider].adapter(broker.url);
  try {
    const hr = issuer.token({ sub: "hr-1", scopes: ["documents:write", "documents:read"], roles: ["HR"] }), ana = issuer.token({ sub: "ana", scopes: ["documents:read"] }), eva = issuer.token({ sub: "eva", scopes: ["documents:read"] });
    const call = (method: string, path: string, token: string, body?: BodyInit, headers: Record<string, string> = {}) => fetch(`${url}/employees${path}`, { method, headers: { authorization: `Bearer ${token}`, ...headers }, ...(body ? { body } : {}) });
    const form = (bytes: Buffer): FormData => { const f = new FormData(); f.set("title", "Fatura"); f.set("document", new Blob([new Uint8Array(bytes)], { type: "application/pdf" }), "Fatura de março.pdf"); return f; };

    // the file, through the orchestrator, to Tomcat and the disk of the service, and back
    const up = await call("POST", "/ana/documents", hr, form(PDF), { "x-correlation-id": "corr-files-0001" }), stored = await up.json() as Record<string, unknown>;
    assert.equal(up.status, 201, JSON.stringify(stored));
    assert.deepEqual([up.headers.get("x-correlation-id"), stored["filename"], stored["size"], stored["checksumSha256"], stored["ownerRef"]], ["corr-files-0001", "Fatura de março.pdf", PDF.length, sha(PDF), "employee:ana"]);
    const file = `/ana/documents/${String(stored["id"])}`, down = await call("GET", file, ana);
    assert.deepEqual([down.status, down.headers.get("content-type"), down.headers.get("x-content-type-options"), sha(Buffer.from(await down.arrayBuffer()))], [200, "application/pdf", "nosniff", sha(PDF)]);
    assert.match(down.headers.get("content-disposition") ?? "", /^attachment/);
    await expectProblem(await call("GET", file, eva), 403, "PSO_AUTH_FORBIDDEN"); // the service decides who may read which file
    await expectProblem(await call("GET", "/ana/documents/f_AAAAAAAAAAAAAAAAAAAAAA", hr), 404, "PSO_HTTP_NOT_FOUND");
    await expectProblem(await call("GET", file, "nope"), 401, "PSO_AUTH_UNAUTHORIZED");
    await expectProblem(await call("POST", "/ana/documents", ana, form(PDF)), 403, "PSO_AUTH_FORBIDDEN");
    await expectProblem(await call("POST", "/ana/documents", hr, form(Buffer.from("MZ".repeat(200)))), 400, "PSO_VALIDATION_FAILED");
    await expectProblem(await call("POST", "/ana/documents", hr, form(Buffer.concat([PDF, Buffer.alloc(1_100_000, 97)]))), 413, "PSO_FILE_TOO_LARGE");
    await until("the temporary files are removed", () => readdirSync(tmp).filter((n) => n.startsWith("pso-upload")).length === 0);

    // the browsers: each one on its own channel only
    const events: Record<string, ChannelEvent[]> = { ana: [], eva: [] }, errors: ChannelsError[] = [], subscribed = new Set<string>();
    for (const [name, token] of [["ana", ana], ["eva", eva]] as const) {
      const c = createPsoChannels({ url: `ws://127.0.0.1:${port}/channels`, getToken: () => token });
      clients.push(c);
      c.subscribe(`employee.${name}`, { onEvent: (x) => events[name]!.push(x), onSubscribed: (ok) => { if (ok) subscribed.add(name); } });
      if (name === "eva") c.subscribe("employee.ana", { onEvent: (x) => events["eva"]!.push(x), onError: (x) => errors.push(x) });
    }
    await until("both subscriptions and the refusal", () => subscribed.size === 2 && errors.length === 1);
    assert.equal(errors[0]!.code, "PSO_CHANNEL_FORBIDDEN");

    // an action publishes, the broker carries, the consumer tells the browser
    const json = { "content-type": "application/json" };
    const accepted = await call("POST", "/approvals", hr, JSON.stringify({ employeeId: "ana", document: "f1" }), json);
    assert.equal(accepted.status, 201, await accepted.text());
    await until("the approved document in the browser", () => events["ana"]!.length === 1);
    assert.deepEqual([events["ana"]![0]!.type, events["ana"]![0]!.payload], ["document.approved", { document: "f1" }]);
    await expectProblem(await call("POST", "/approvals", hr, JSON.stringify({ employeeId: "ana", admin: true }), json), 400, "PSO_VALIDATION_FAILED");

    // another service publishes a channel event (what `channels:enable` in a service does): only a declared publisher is delivered
    const registry = new EventRegistry(); registry.add({ name: "channels.publish", version: 1, channel: "channels-events", key: "channel" });
    const publish = async (source: string, type: string): Promise<void> => { const r = new DispatchRuntime({ settings: { ...DEFAULT_SETTINGS, source }, adapter, registry }); await r.publish("channels.publish", { v: 1, id: randomUUID(), type, channel: "employee.ana", ts: new Date().toISOString(), source, payload: { paid: true } }); };
    await adapter.connect();
    await publish("intruder", "payment.forged"); await publish("hr", "payment.approved");
    await until("the event of the service", () => events["ana"]!.length === 2);
    assert.equal(events["ana"]![1]!.type, "payment.approved");
    assert.equal(events["eva"]!.length, 0);

    const ready = await (await fetch(`${url}/health/ready`)).json() as { status: string; checks: Record<string, { status: string }> };
    assert.deepEqual([ready.status, ready.checks["dispatch"]?.status], ["UP", "UP"]);
  } catch (e) { (e as Error).message += `\n--- orchestrator ---\n${app.logs().slice(-3000)}`; throw e; }
  finally { for (const c of clients) c.close(); await adapter.close().catch(() => undefined); killTree(app.child); }
  } finally { broker.remove(); }
});
