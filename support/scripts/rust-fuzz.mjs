#!/usr/bin/env node
// Coverage-guided fuzzing of the Rust SDK with libFuzzer, in Docker (Linux): the targets of dependency/rust/crates/pso-fuzz (the HTTP
// head, chunked bodies, JSON, base64url, JWT, JWKS, configuration, the Dispatch envelope, RESP replies, contract patterns, AMQP frames, Kafka responses and record batches, the answers the service client reads), each for a fixed time. PSO's own fuzzer runs the same targets on
// every `cargo test`; this run adds coverage guidance.
//
//   node support/scripts/rust-fuzz.mjs [--seconds 60] [--targets http_head,jwt] [--jobs 1]
//
// The image (dependency/rust/fuzz/Dockerfile) is built once and reused. The corpus grows in dependency/rust/fuzz/corpus/<target> from
// one run to the next (ignored by Git). A crash or a broken property stops that target: the input is in
// dependency/rust/fuzz/artifacts/<target>/; fix the parser, then keep the input as crates/pso-fuzz/regressions/<target>/<name>.bin.
// Exit code: 0 when every target ran its time without a finding, 1 on a finding, 2 when the run could not happen.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const RUST = join(ROOT, "dependency", "rust");
const FUZZ = join(RUST, "fuzz");
const IMAGE = "pso-fuzz-rust:2";
const ALL = ["http_head", "chunked", "json", "base64", "jwt", "jwks", "config", "envelope", "resp", "regex", "amqp", "kafka", "http_response"];

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
};
const seconds = Number(arg("seconds", "60"));
const jobs = Number(arg("jobs", "1"));
const targets = arg("targets", ALL.join(",")).split(",").map((t) => t.trim()).filter(Boolean);
const unknown = targets.filter((t) => !ALL.includes(t));
if (!Number.isInteger(seconds) || seconds < 1 || !Number.isInteger(jobs) || jobs < 1 || unknown.length) {
  console.error(`usage: node support/scripts/rust-fuzz.mjs [--seconds N] [--jobs N] [--targets ${ALL.join(",")}]${unknown.length ? `\nunknown target(s): ${unknown.join(", ")}` : ""}`);
  process.exit(2);
}

const docker = (args, opts = {}) => spawnSync("docker", args, { stdio: "inherit", windowsHide: true, ...opts });
if (spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { stdio: "ignore", windowsHide: true }).status !== 0) {
  console.error("Docker is not running: libFuzzer runs on Linux, in a container. Start Docker and run this again.");
  process.exit(2);
}
if (spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore", windowsHide: true }).status !== 0) {
  console.log(`building ${IMAGE} (once)`);
  if (docker(["build", "-t", IMAGE, FUZZ]).status !== 0) { console.error("the fuzzing image could not be built"); process.exit(2); }
}

// the registry and the build output survive between runs; the sources are mounted read-write so the corpus and artifacts land here
const run = (command) => docker([
  "run", "--rm", "-v", `${RUST}:/work`, "-v", "pso-fuzz-cargo-registry:/usr/local/cargo/registry",
  "-e", "CARGO_TARGET_DIR=/work/fuzz/target", "-w", "/work/fuzz", IMAGE, "sh", "-c", command,
]);

if (run("cargo run --quiet --release --bin seeds").status !== 0) { console.error("the seed corpus could not be written"); process.exit(2); }

// a finding is an input libFuzzer saved during this run (one left by an earlier run is not reported again); a target that stopped
// without one could not be built or run, which is not a finding
const savedInputs = (dir) => (existsSync(dir) ? readdirSync(dir).filter((f) => /^(crash|timeout|oom|leak)-/.test(f)) : []);
const findings = [];
const failures = [];
for (const target of targets) {
  console.log(`\n== ${target}: ${seconds} s`);
  const flags = [`-max_total_time=${seconds}`, "-rss_limit_mb=2048", "-timeout=5", `-jobs=${jobs}`, `-workers=${jobs}`, "-print_final_stats=1"];
  const dir = join(FUZZ, "artifacts", target);
  const before = new Set(savedInputs(dir));
  const r = run(`cargo fuzz run --release ${target} corpus/${target} -- ${flags.join(" ")}`);
  const crashes = savedInputs(dir).filter((f) => !before.has(f));
  if (crashes.length) findings.push(`${target}: ${crashes.join(", ")}`);
  else if (r.status !== 0) failures.push(`${target}: exit ${r.status}`);
}

if (failures.length) console.error(`\nCOULD NOT RUN (see the output above):\n  ${failures.join("\n  ")}`);

if (findings.length) console.log(`\nFINDINGS (inputs under dependency/rust/fuzz/artifacts/):\n  ${findings.join("\n  ")}`);
else if (!failures.length) console.log(`\nno findings: ${targets.length} target(s), ${seconds} s each`);
process.exit(findings.length ? 1 : failures.length ? 2 : 0);
