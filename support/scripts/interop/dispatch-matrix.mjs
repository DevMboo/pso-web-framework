// Cross-runtime PSO Dispatch interoperability matrix: every producer runtime x every consumer runtime x Redis Streams, RabbitMQ, Kafka.
//
//   node support/scripts/interop/dispatch-matrix.mjs [--providers redis,rabbitmq,kafka] [--runtimes ts,spring,dotnet,laravel,fastapi,django,rust] [--keep]
//
// The five backend runtimes of a workspace plus the Node orchestrator: spring (Spring Boot through the PSO starters), dotnet (Pso.AspNetCore
// hosting), laravel (pso/laravel), fastapi (pso-fastapi: Pso.from_environment, @pso.handler, the application lifespan) and django (pso-django:
// handlers.py run by manage.py pso_worker, pso_django.dispatch.publish). "python" (pso-sdk alone) and "php" remain as aliases. "rust" (the
// experimental runtime: pso-dispatch with its own Redis and AMQP clients) takes part in the Redis and RabbitMQ rounds, only when asked for.
//
// Brokers and agents run in one private Docker network (nothing is published on the host; Kafka advertises its service name). Each agent
// is a small program on its runtime's PSO development kit (support/scripts/interop/agents/*) speaking a line protocol. Every consumer runs with
// trust "required" and the verification keys of every producer; every producer signs with its own key. For each pair the consumer must
// receive the event with the producer's envelope id, source, correlation id, version and EXACT payload (deep equality and identical canonical
// bytes), and report the producer as the VERIFIED source. A producer that claims another service's name without its key must never reach a
// handler.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, copyFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const PROVIDERS = arg("providers", "redis,rabbitmq,kafka").split(",");
const RUNTIMES = arg("runtimes", "ts,spring,dotnet,laravel,fastapi,django").split(",");
const KEEP = process.argv.includes("--keep");
const RUN = randomBytes(3).toString("hex");
const NET = `pso-interop-${RUN}`;
const docker = (...a) => spawnSync("docker", a, { encoding: "utf8", windowsHide: true, env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
const must = (r, what) => { if (r.status !== 0) { console.error(`${what} failed:\n${(r.stderr || r.stdout).slice(-2000)}`); cleanup(); process.exit(1); } return r; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hostPath = (p) => p.replace(/\\/g, "/");
const containers = [];
function cleanup() { if (KEEP) return; for (const c of containers) docker("rm", "-f", c); docker("network", "rm", NET); }
process.on("SIGINT", () => { cleanup(); process.exit(130); });

let pass = 0, fail = 0;
const results = [];
const check = (name, ok, detail = "") => { ok ? pass++ : fail++; results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? `  ${detail}` : ""}`); };

// ---------------------------------------------------------------- brokers
must(docker("network", "create", NET), "network");
const broker = (name, ...args) => { const c = `${NET}-${name}`; containers.push(c); must(docker("run", "-d", "--name", c, "--network", NET, "--network-alias", name, ...args), name); return c; };
if (PROVIDERS.includes("redis")) broker("redis", "redis:7-alpine", "redis-server", "--appendonly", "yes");
if (PROVIDERS.includes("rabbitmq")) broker("rabbitmq", "rabbitmq:3.13-alpine");
if (PROVIDERS.includes("kafka")) broker("kafka", "-e", "KAFKA_NODE_ID=1", "-e", "KAFKA_PROCESS_ROLES=broker,controller", "-e", "KAFKA_LISTENERS=PLAINTEXT://:9092,CONTROLLER://:9093",
  "-e", "KAFKA_ADVERTISED_LISTENERS=PLAINTEXT://kafka:9092", "-e", "KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER", "-e", "KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT",
  "-e", "KAFKA_CONTROLLER_QUORUM_VOTERS=1@localhost:9093", "-e", "KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1", "-e", "KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR=1",
  "-e", "KAFKA_TRANSACTION_STATE_LOG_MIN_ISR=1", "-e", "KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS=0", "apache/kafka:3.8.0");
const ready = {
  redis: () => docker("exec", `${NET}-redis`, "redis-cli", "ping").stdout.includes("PONG"),
  rabbitmq: () => { const l = docker("logs", `${NET}-rabbitmq`); return `${l.stdout}${l.stderr}`.includes("Server startup complete"); },
  kafka: () => { const l = docker("logs", `${NET}-kafka`); return `${l.stdout}${l.stderr}`.includes("Kafka Server started"); },
};
for (const p of PROVIDERS) { const end = Date.now() + 120_000; while (!ready[p]()) { if (Date.now() > end) { console.error(`${p} did not become ready`); cleanup(); process.exit(1); } await sleep(1000); } }
const BROKER_ENV = { PSO_TEST_REDIS_URL: "redis://redis:6379", PSO_TEST_RABBITMQ_URL: "amqp://guest:guest@rabbitmq:5672", PSO_TEST_KAFKA_BROKERS: "kafka:9092" };

// ---------------------------------------------------------------- agents
const work = mkdtempSync(join(tmpdir(), "pso-interop-"));
const repo = `type=bind,src=${hostPath(ROOT)},dst=/repo,readonly`;
// npm workspace links on a Docker Desktop host point at /mnt/host/<drive>/<path>: the same checkout mounted there makes them resolve
const hostAlias = /^[A-Za-z]:/.test(ROOT) ? [`type=bind,src=${hostPath(ROOT)},dst=/mnt/host/${ROOT[0].toLowerCase()}${hostPath(ROOT.slice(2))},readonly`] : [];
const AGENTS = {
  ts: { image: "node:24.18.0-slim", cmd: ["node", "/repo/support/scripts/interop/agents/ts_agent.ts"], mounts: [repo, ...hostAlias] },
  python: { image: `pso-interop-python:${RUN}`, cmd: ["python", "/repo/support/scripts/interop/agents/python_agent.py"], mounts: [repo] },
  dotnet: { image: "mcr.microsoft.com/dotnet/aspnet:10.0.15-noble", cmd: ["dotnet", "/agent/Pso.InteropAgent.dll"], mounts: [repo, `type=bind,src=${hostPath(join(work, "dotnet"))},dst=/agent,readonly`], env: { CL_EVENTS_DIR: "/repo/support/scripts/interop/dispatch" } },
  php: { image: "", cmd: ["php", "/repo/support/scripts/interop/agents/php_agent.php"], mounts: [repo], env: { CL_AUTOLOAD: "/repo/dependency/php/pso-laravel/vendor/autoload.php" } },
  spring: { image: "eclipse-temurin:21.0.8_9-jre-noble", cmd: ["java", "-XX:TieredStopAtLevel=1", "-jar", "/agent/agent.jar"], mounts: [`type=bind,src=${hostPath(join(work, "spring"))},dst=/agent,readonly`] },
  fastapi: { image: `pso-interop-python:${RUN}`, cmd: ["python", "/repo/support/scripts/interop/agents/fastapi_agent.py"], mounts: [repo] },
  django: { image: `pso-interop-python:${RUN}`, cmd: ["python", "/repo/support/scripts/interop/agents/django_agent.py"], mounts: [repo] },
  rust: { image: "debian:trixie-slim", cmd: ["/agent/pso-interop-agent"], mounts: [repo, `type=bind,src=${hostPath(join(work, "rust", "release"))},dst=/agent,readonly`], env: { CL_EVENTS_DIR: "/repo/support/scripts/interop/dispatch" } },
};
/** The providers each runtime speaks (every runtime not listed speaks all of them). */
const SPEAKS = { rust: ["redis", "rabbitmq"] };
const speaks = (rt, provider) => (SPEAKS[rt] ?? ["redis", "rabbitmq", "kafka"]).includes(provider);
AGENTS.laravel = AGENTS.php;
if (RUNTIMES.some((r) => ["python", "fastapi", "django"].includes(r))) {
  const ctx = join(work, "python");
  mkdirSync(join(ctx, "wheels"), { recursive: true });
  const kit = join(ROOT, "dependency/python/wheels");
  for (const w of readdirSync(kit)) copyFileSync(join(kit, w), join(ctx, "wheels", w));
  writeFileSync(join(ctx, "Dockerfile"), ["FROM python:3.13.18-slim-trixie", "COPY wheels /wheels",
    // the three PSO wheels and their framework dependencies (the exact versions the templates lock)
    "RUN pip install --no-cache-dir --disable-pip-version-check --find-links /wheels pso-sdk[redis,rabbitmq,kafka]==0.3.0 pso-fastapi==0.3.0 pso-django==0.3.0 fastapi==0.165.0 django==5.2.19 djangorestframework==3.18.3", ""].join("\n"));
  must(docker("build", "-q", "-t", AGENTS.python.image, ctx), "python agent image");
}
if (RUNTIMES.includes("dotnet")) {
  mkdirSync(join(work, "dotnet"), { recursive: true });
  must(docker("run", "--rm", "--mount", `type=bind,src=${hostPath(ROOT)},dst=/repo`, "--mount", `type=bind,src=${hostPath(join(work, "dotnet"))},dst=/out`, "--mount", "type=volume,src=pso-nuget-cache,dst=/root/.nuget/packages",
    "mcr.microsoft.com/dotnet/sdk:10.0.404-noble", "dotnet", "publish", "/repo/support/scripts/interop/agents/dotnet/Pso.InteropAgent.csproj", "-c", "Release", "-o", "/out", "-nologo", "-v", "q"), ".NET agent build");
}
if (RUNTIMES.includes("spring")) {
  // the Spring agent depends on the PSO starters of THIS checkout: installed into a Maven cache volume, then the agent is packaged against them
  mkdirSync(join(work, "spring"), { recursive: true });
  const mvn = (dir, ...a) => docker("run", "--rm", "--mount", `type=bind,src=${hostPath(ROOT)},dst=/repo`, "--mount", "type=volume,src=pso-interop-m2,dst=/root/.m2", "-w", dir, "maven:3.9.9-eclipse-temurin-21", "mvn", "-q", "-B", ...a);
  must(mvn("/repo/dependency/java", "-DskipTests", "-Dmaven.javadoc.skip=true", "-Dgpg.skip=true", "install"), "dependency/java install (Maven)");
  must(mvn("/repo/support/scripts/interop/agents/spring", "-DskipTests", "package"), "Spring agent build");
  must(docker("run", "--rm", "--mount", `type=bind,src=${hostPath(ROOT)},dst=/repo`, "--mount", `type=bind,src=${hostPath(join(work, "spring"))},dst=/out`, "busybox:1.36", "cp", "/repo/support/scripts/interop/agents/spring/target/agent.jar", "/out/agent.jar"), "Spring agent copy");
}
if (RUNTIMES.includes("rust")) {
  // the agent is built from the crates of THIS checkout in the pinned toolchain image; the registry cache is a named volume
  mkdirSync(join(work, "rust"), { recursive: true });
  must(docker("run", "--rm", "--mount", `type=bind,src=${hostPath(ROOT)},dst=/repo,readonly`, "--mount", `type=bind,src=${hostPath(join(work, "rust"))},dst=/out`, "--mount", "type=volume,src=pso-interop-cargo,dst=/usr/local/cargo/registry",
    "-e", "CARGO_TARGET_DIR=/out", "rust:1.100.1-slim-trixie", "cargo", "build", "--release", "--locked", "-q", "--manifest-path", "/repo/support/scripts/interop/agents/rust/Cargo.toml"), "Rust agent build");
}
if (RUNTIMES.includes("php") || RUNTIMES.includes("laravel")) AGENTS.php.image = spawnSync("docker", ["images", "pso-toolchain-php", "--format", "{{.Repository}}:{{.Tag}}"], { encoding: "utf8" }).stdout.trim().split("\n")[0];

const SOURCES = Object.fromEntries(RUNTIMES.map((r) => [r, `${r}-agent`]));
const KEYS = Object.fromEntries(RUNTIMES.map((r) => [r, randomBytes(30).toString("base64url")]));
const envName = (s) => s.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
const trustEnv = Object.fromEntries(RUNTIMES.map((r) => [`PSO_DISPATCH_TRUST_KEY_${envName(SOURCES[r])}`, KEYS[r]]));
const envArgs = (o) => Object.entries(o).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
const runArgs = (rt, name, env) => ["run", "--rm", "-i", "--name", name, "--network", NET, ...AGENTS[rt].mounts.flatMap((m) => ["--mount", m]), ...envArgs({ ...BROKER_ENV, ...(AGENTS[rt].env ?? {}), ...env }), AGENTS[rt].image, ...AGENTS[rt].cmd];

function startConsumer(rt, provider) {
  const name = `${NET}-c-${rt}-${provider}`;
  containers.push(name);
  const child = spawn("docker", runArgs(rt, name, { CL_MODE: "consume", CL_PROVIDER: provider, CL_SOURCE: `consumer-${rt}`, CL_GROUP: `g-${rt}-${provider}-${RUN}`, CL_TRUST_MODE: "required", ...trustEnv }), { windowsHide: true, env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
  const c = { rt, child, lines: [], ready: false, stderr: "" };
  let buf = "";
  child.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l === "READY") c.ready = true; else if (l.startsWith("RECEIVED ")) c.lines.push(JSON.parse(l.slice(9))); } });
  child.stderr.on("data", (d) => { c.stderr += d; });
  return c;
}

function publish(rt, provider, type, payload, id, correlation, opts = {}) {
  const r = spawnSync("docker", runArgs(rt, `${NET}-p-${rt}-${randomBytes(2).toString("hex")}`, {
    CL_MODE: "publish", CL_PROVIDER: provider, CL_SOURCE: opts.source ?? SOURCES[rt], CL_TYPE: type, CL_PAYLOAD: JSON.stringify(payload), CL_ID: id, CL_CORRELATION: correlation,
    PSO_DISPATCH_SIGNING_KEY: opts.key ?? KEYS[rt],
  }), { encoding: "utf8", windowsHide: true, timeout: 180_000, env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
  return { ok: /^PUBLISHED /m.test(r.stdout), out: `${r.stdout}${r.stderr}`.trim().split("\n").slice(-4).join(" | ") };
}

const canon = (v) => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
const equal = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const typed = (producer) => ({ orderId: randomUUID(), placedAt: "2026-11-28T12:34:56.789Z", total: "1234.50", currency: "BRL", items: [{ sku: "KB-100", quantity: 2 }, { sku: "MS-7", quantity: 1 }],
  note: null, customer: `José Ñandú 😀 中文 ${producer}`, discount: 0.1 });

for (const provider of PROVIDERS) {
  console.log(`\n=== ${provider}`);
  const runtimes = RUNTIMES.filter((rt) => speaks(rt, provider));
  const consumers = runtimes.map((rt) => startConsumer(rt, provider));
  const end = Date.now() + 240_000;
  while (consumers.some((c) => !c.ready) && Date.now() < end) await sleep(500);
  for (const c of consumers) check(`${provider}: ${c.rt} consumer started`, c.ready, c.stderr.slice(-400));
  if (provider === "kafka") await sleep(8000); // consumer group assignment
  for (const producer of runtimes) {
    for (const [type, payload] of [["it.user-created", { run: `${producer}-${RUN}`, n: 7, mode: "ok" }], ["it.order-placed", typed(producer)]]) {
      const id = randomUUID(), correlation = `corr-${producer}-${randomBytes(4).toString("hex")}`;
      const p = publish(producer, provider, type, payload, id, correlation);
      check(`${provider}: ${producer} publishes ${type}`, p.ok, p.out);
      if (!p.ok) continue;
      const deadline = Date.now() + 60_000;
      for (const c of consumers) {
        let got;
        while (!(got = c.lines.find((l) => l.id === id)) && Date.now() < deadline) await sleep(200);
        const ok = !!got && got.type === type && got.source === SOURCES[producer] && got.correlationId === correlation && got.version === 1 && got.verifiedSource === SOURCES[producer]
          && equal(got.payload, payload) && got.canonical === JSON.stringify(canon(payload));
        check(`${provider}: ${producer} -> ${c.rt} ${type}`, ok, got ? JSON.stringify({ source: got.source, verified: got.verifiedSource, corr: got.correlationId, canonical: got.canonical === JSON.stringify(canon(payload)), payloadEqual: equal(got.payload, payload) }) : "not received");
      }
    }
  }
  // a producer claiming another service's name without that service's key: refused by every consumer (dead-lettered, never handled)
  const forger = runtimes[0], victim = runtimes[runtimes.length - 1];
  const fid = randomUUID();
  const f = publish(forger, provider, "it.user-created", { run: `forged-${RUN}`, n: 1, mode: "ok" }, fid, "corr-forged-1", { source: SOURCES[victim], key: randomBytes(30).toString("base64url") });
  check(`${provider}: forged publish accepted by the broker`, f.ok, f.out);
  await sleep(provider === "kafka" ? 8000 : 4000);
  for (const c of consumers) check(`${provider}: ${c.rt} refuses a forged source (${SOURCES[victim]})`, !c.lines.some((l) => l.id === fid));
  for (const c of consumers) c.child.stdin.end();
  await sleep(1500);
  for (const c of consumers) { try { c.child.kill(); } catch { /* gone */ } docker("rm", "-f", `${NET}-c-${c.rt}-${provider}`); }
}

writeFileSync(join(ROOT, "support/scripts/interop/last-dispatch-matrix.json"), JSON.stringify({ run: RUN, providers: PROVIDERS, runtimes: RUNTIMES, pass, fail, results }, null, 2) + "\n");
rmSync(work, { recursive: true, force: true });
cleanup();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
