// The experimental Rust runtime in the CLI: the --experimental gate, the service-rust template (with and without the CRUD), its
// generators, Rust's test harness read from its text output, the testing:install plan, and what the runtime refuses because it does not
// have it yet. No Rust toolchain is needed: the services are created with --no-lock.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pso, tmp } from "./helpers.ts";
import { parseEnvFile } from "../src/project-env.ts";
import { TEMPLATES_DIR } from "../src/templates.ts";
import { RUNTIMES, isExperimentalRuntime, EXPERIMENTAL_RUNTIMES } from "@pso/core";
import { integrationOf, nextSqlVersion } from "../src/runtimes/integrations.ts";
import { nativeMakeFiles, rustModuleRegistration } from "../src/runtimes/generators.ts";
import { lockFileOf } from "../src/runtimes/lifecycle.ts";
import { rustServiceScopes } from "../src/runtimes/rust-routes.ts";
import { fromLibtest } from "../src/testing/normalize.ts";
import { planFor } from "../src/testing/adapters.ts";
import { COVERAGE_TARGET_DIR, IGNORED_FILES, coverageEnv, testExecutables } from "../src/testing/rust-coverage.ts";
import { RUST_WATCHED, triggers, watchLoop } from "../src/testing/watch.ts";
import { nativeDenyByDefault } from "../src/commands-security.ts";
import { nativeHandlers } from "../src/commands-studio.ts";
import { nativeConsumers, nativeDispatchEnv, readNativeDispatch } from "../src/runtimes/dispatch-native.ts";

const dirs: string[] = [];
after(() => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* the OS reaps temp */ } } });

const SKIP = new Set([".pso", "target"]);
function files(dir: string, base = dir): string[] {
  return readdirSync(dir).flatMap((n) => { const p = join(dir, n); return SKIP.has(n) ? [] : statSync(p).isDirectory() ? files(p, base) : [relative(base, p).replace(/\\/g, "/")]; });
}

async function workspace(prefix: string): Promise<string> {
  const root = tmp(prefix); dirs.push(root);
  assert.equal((await pso(root, "create", "workspace", "shop")).code, 0);
  return join(root, "shop");
}

test("rust is an experimental runtime: pso create asks for --experimental, and the flag belongs to it only", async () => {
  assert.equal(isExperimentalRuntime("rust"), true);
  assert.deepEqual([...EXPERIMENTAL_RUNTIMES], ["rust", "nestjs"]);
  assert.equal(RUNTIMES.rust.packages, "cargo");
  const ws = await workspace("pso-rust-gate-");
  const refused = await pso(ws, "create", "service", "catalog", "--runtime", "rust", "--no-lock");
  assert.equal(refused.code, 1);
  assert.match(refused.err, /experimental/);
  assert.match(refused.err, /--runtime rust --experimental/);
  const misplaced = await pso(ws, "create", "service", "billing", "--runtime", "fastapi", "--experimental", "--no-lock");
  assert.equal(misplaced.code, 1);
  assert.match(misplaced.err, /--experimental applies to a service of an experimental runtime/);
  const unknown = await pso(ws, "create", "service", "billing", "--runtime", "go");
  assert.match(unknown.err, /experimental, with --experimental: rust/);
  assert.deepEqual(readdirSync(join(ws, "services")).filter((d) => d !== ".gitkeep"), [], "nothing was written");
});

test("the service-rust template: the CRUD or none, no marker left, the kit vendored as a source tree, a health test in both", async () => {
  const ws = await workspace("pso-rust-tpl-");
  for (const tpl of ["crud", "empty"] as const) {
    const name = `${tpl}-svc`;
    const r = await pso(ws, "create", "service", name, "--runtime", "rust", "--experimental", "--template", tpl, "--no-lock");
    assert.equal(r.code, 0, r.err);
    const dir = join(ws, "services", name), all = files(dir);
    for (const f of all) assert.doesNotMatch(readFileSync(join(dir, f), "utf8"), /pso:crud|\{\{\w+\}\}/, `${name}/${f}: marker or variable left`);
    assert.ok(all.includes("tests/health.rs"), `${name}: health test`);
    assert.ok(all.includes("migrations/README.md"), `${name}: the migrations folder exists`);
    const product = all.filter((f) => /product/i.test(f));
    if (tpl === "empty") assert.deepEqual(product, [], `${name}: CRUD left in ${product.join(", ")}`);
    else assert.deepEqual(product.sort(), ["migrations/V1__create_products.sql", ...["controller", "mod", "model", "repository", "request", "routes", "service"].map((f) => `src/modules/products/${f}.rs`), "tests/product_request.rs", "tests/products.rs"]);
    // the shared part (src/app/) and the modules folder exist in both; the CRUD is one module, declared and routed
    for (const f of ["src/lib.rs", "src/app/mod.rs", "src/app/state.rs", "src/app/routes.rs", "src/modules/mod.rs"]) assert.ok(all.includes(f), `${name}: ${f}`);
    assert.equal(/pub mod products;/.test(readFileSync(join(dir, "src", "modules", "mod.rs"), "utf8")), tpl === "crud");
    assert.equal(/modules::products::routes\(\)/.test(readFileSync(join(dir, "src", "app", "routes.rs"), "utf8")), tpl === "crud");
    assert.match(readFileSync(join(dir, "Cargo.toml"), "utf8"), new RegExp(`name = "${name}"`));
    // the commented settings file: named for `pso dev`, active in nothing until a line is uncommented, and the secrets file ignored
    assert.ok(all.includes(".env.development") && !all.some((f) => f.includes("__dotenv__")), `${name}: .env.development`);
    assert.deepEqual(parseEnvFile(readFileSync(join(dir, ".env.development"), "utf8")), {}, `${name}: every setting is commented out`);
    assert.match(readFileSync(join(dir, ".gitignore"), "utf8"), /^\.env$/m);
    // the kit: the PSO workspace manifest and the crates as source, under .pso/vendor/cargo (the paths Cargo.toml names)
    const kit = join(dir, ".pso", "vendor", "cargo");
    assert.ok(statSync(join(kit, "Cargo.toml")).isFile());
    for (const c of ["pso", "pso-json", "pso-testing"]) assert.ok(statSync(join(kit, "crates", c, "src", "lib.rs")).isFile(), c);
    assert.doesNotMatch(readFileSync(join(kit, "crates", "pso-security", "Cargo.toml"), "utf8"), /dev-dependencies|pso-test-pki/, "dev-dependencies stay in the framework");
  }
  const ws2 = JSON.parse(readFileSync(join(ws, "pso.workspace.json"), "utf8")) as { services: Array<{ name: string; runtime: string; health: string }> };
  assert.deepEqual(ws2.services.map((s) => [s.name, s.runtime, s.health]), [["crud-svc", "rust", "/health/ready"], ["empty-svc", "rust", "/health/ready"]]);
});

test("the commented settings file of service-rust names every variable the runtime reads, and none it does not", () => {
  const text = readFileSync(join(TEMPLATES_DIR, "service-rust", "__dotenv__.development"), "utf8");
  const listed = new Set(text.match(/\b(?:PSO_[A-Z0-9_]+|PORT|HOST)\b/g));
  const crates = join(TEMPLATES_DIR, "..", "..", "..", "dependency", "rust", "crates");
  // pso-core reads the service settings (and the upstreams, PSO_OAUTH_*, PSO_OTEL_*); pso-dispatch reads PSO_DISPATCH_* (its trust keys too)
  const config = ["pso-core/src/config.rs", "pso-core/src/config/upstream.rs", "pso-core/src/config/telemetry.rs", "pso-core/src/config/token_checks.rs", "pso-dispatch/src/settings.rs", "pso-dispatch/src/trust.rs"].map((f) => readFileSync(join(crates, ...f.split("/")), "utf8")).join("\n");
  const read = new Set([...config.matchAll(/"((?:PSO_[A-Z0-9_]+[A-Z0-9])|PORT|HOST)"/g)].map((m) => m[1]!));
  assert.ok(read.size > 30, "the settings reader was found");
  assert.deepEqual([...read].filter((v) => !listed.has(v)).sort(), [], "read by the runtime, missing from the file");
  // the variables of one upstream are its name followed by a suffix the runtime reads ("_TLS", "_RETRY_MAX_ATTEMPTS", ...)
  const suffixes = new Set([...readFileSync(join(crates, "pso-core", "src", "config", "upstream.rs"), "utf8").matchAll(/"(_[A-Z0-9_]+[A-Z0-9])"/g)].map((m) => m[1]!));
  assert.ok(suffixes.has("_TLS_CA_FILE") && suffixes.has("_CIRCUIT_BREAKER"), "the upstream suffixes were found");
  const upstream = (v: string) => ["PSO_UPSTREAM_INVENTORY", "PSO_UPSTREAM_BILLING_API"].includes(v) || [...suffixes].some((s) => v === `PSO_UPSTREAM_INVENTORY${s}`);
  assert.deepEqual([...listed].filter((v) => !read.has(v) && !upstream(v) && v !== "PSO_DISPATCH_TRUST_KEY_").sort(), [], "in the file, unknown to the runtime");
  for (const s of ["PSO_DB_PASSWORD=", "PSO_DISPATCH_SIGNING_KEY=", "PSO_DISPATCH_REDIS_URL="]) assert.ok(!text.includes(s), `${s} is a secret: it never appears as a line to fill in`);
});

test("the rust integration: lock file, commands, CRUD files, and SQL migrations numbered after the last one", () => {
  const rust = integrationOf("rust");
  assert.equal(lockFileOf("rust"), "Cargo.lock");
  assert.deepEqual(rust.lock, [["cargo", "generate-lockfile"]]);
  assert.deepEqual(rust.build.at(-1), ["cargo", "clippy", "--locked", "--all-targets", "--", "-D", "warnings"], "the lint gate is part of pso build");
  const crud = rust.crudFiles({ name: "x", port: 1, prefix: "/x", dbname: "x", crud: true });
  for (const f of ["src/modules/products/mod.rs", "src/modules/products/repository.rs", "migrations/V1__create_products.sql", "tests/products.rs", "tests/product_request.rs"]) assert.ok(crud(f), f);
  for (const f of ["src/lib.rs", "src/modules/mod.rs", "src/app/routes.rs", "tests/health.rs", "migrations/README.md"]) assert.ok(!crud(f), f);
  const dir = tmp("pso-rust-mig-"); dirs.push(dir);
  assert.equal(nextSqlVersion(join(dir, "migrations")), 1);
  mkdirSync(join(dir, "migrations"));
  for (const f of ["V1__a.sql", "V7__b.sql", "README.md", "v3__c.SQL"]) writeFileSync(join(dir, "migrations", f), "");
  assert.equal(nextSqlVersion(join(dir, "migrations")), 8);
  assert.deepEqual(Object.keys(rust.migration(dir, "add-stock").files ?? {}), ["migrations/V8__add_stock.sql"]);
});

test("make:<kind> for a rust service writes one file of src/modules/<name>/ per role, declares it and routes it; elsewhere it is refused", () => {
  const dir = tmp("pso-rust-make-"); dirs.push(dir);
  assert.throws(() => nativeMakeFiles("rust", "controller", "orders", dir), /does not have the modules layout/);
  mkdirSync(join(dir, "src", "modules"), { recursive: true }); mkdirSync(join(dir, "src", "app"));
  writeFileSync(join(dir, "src", "modules", "mod.rs"), "//! The features.\n\npub mod products;\n");
  writeFileSync(join(dir, "src", "app", "routes.rs"), "pub fn routes(context: Context) -> (State, Router<State>) {\n    let routes = Router::new();\n    (State::new(context), routes)\n}\n");
  const controller = nativeMakeFiles("rust", "controller", "orders", dir);
  assert.deepEqual(Object.keys(controller), ["src/modules/orders/routes.rs", "src/modules/orders/controller.rs"]);
  assert.match(controller["src/modules/orders/routes.rs"]!, /scopes = \["orders:read"\];\n\n\s+GET "\/orders" scopes\("orders:read"\) => controller::list,/);
  assert.match(controller["src/modules/orders/controller.rs"]!, /pub\(super\) async fn list/);
  assert.match(nativeMakeFiles("rust", "dto", "orders", dir)["src/modules/orders/request.rs"]!, /pub struct OrdersRequest/);
  assert.match(nativeMakeFiles("rust", "entity", "orders", dir)["src/modules/orders/model.rs"]!, /table `orders`/);
  const service = nativeMakeFiles("rust", "service", "orders", dir);
  assert.deepEqual(Object.keys(service), ["src/modules/orders/service.rs", "src/modules/orders/repository.rs"], "the service brings the repository it asks");
  assert.match(service["src/modules/orders/repository.rs"]!, /SELECT 1 FROM orders WHERE id = \$1/);
  assert.match(nativeMakeFiles("rust", "repository", "orders", dir)["src/modules/orders/repository.rs"]!, /pub async fn exists/);
  assert.throws(() => nativeMakeFiles("rust", "dispatch-handler", "orders", dir), (e: Error & { hint?: string }) => /not available for a rust service/.test(e.message) && e.hint === "Available: make:controller, make:dto, make:entity, make:service, make:repository");
  // registration: the module's mod.rs (sorted declarations, the routes re-exported), src/modules/mod.rs, the route table
  const reg = rustModuleRegistration(dir, controller);
  assert.equal(reg["src/modules/orders/mod.rs"], "//! Orders: one feature of the service (routes, controller, request, model, service, repository).\n\npub mod controller;\npub mod routes;\n\npub use routes::routes;\n");
  assert.equal(reg["src/modules/mod.rs"], "//! The features.\n\npub mod orders;\npub mod products;\n");
  assert.match(reg["src/app/routes.rs"]!, /let routes = Router::new\(\);\n    let routes = routes\.merge\(crate::modules::orders::routes\(\)\);\n    \(State::new/);
  for (const [rel, text] of Object.entries({ ...controller, ...reg })) { mkdirSync(join(dir, rel, ".."), { recursive: true }); writeFileSync(join(dir, rel), text); }
  const more = rustModuleRegistration(dir, nativeMakeFiles("rust", "dto", "orders", dir));
  assert.deepEqual(Object.keys(more), ["src/modules/orders/mod.rs"], "already declared and routed: only the new file is declared");
  assert.match(more["src/modules/orders/mod.rs"]!, /pub mod controller;\npub mod request;\npub mod routes;/);
  assert.deepEqual(rustModuleRegistration(dir, controller), {}, "a second run changes nothing");
});

// what `cargo test --no-fail-fast` prints (Rust 1.100 on Windows): three binaries, a passing test, an assertion, an unexpected panic,
// a pending scenario and a plain ignored test
const OUTPUT = `   Compiling catalog v0.1.0
     Running unittests src\\lib.rs (target\\debug\\deps\\app-0f1e.exe)

running 0 tests

test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

     Running tests\\product_request.rs (target\\debug\\deps\\product_request-1a2b.exe)

running 4 tests
test a_valid_request_is_normalized ... ok
test sorting_accepts_only_the_listed_fields ... FAILED
test validate ... ignored, PENDING: write the scenario of ProductRequest.validate
test slow_case ... ignored

failures:

---- sorting_accepts_only_the_listed_fields stdout ----

thread 'sorting_accepts_only_the_listed_fields' (20260) panicked at tests\\product_request.rs:3:5:
assertion \`left == right\` failed
  left: 401
 right: 404
note: run with \`RUST_BACKTRACE=1\` environment variable to display a backtrace


failures:
    sorting_accepts_only_the_listed_fields

test result: FAILED. 1 passed; 1 failed; 2 ignored; 0 measured; 0 filtered out; finished in 0.01s

     Running tests\\products.rs (target\\debug\\deps\\products-3c4d.exe)

running 2 tests
test integration::crud_lifecycle ... FAILED
test integration::paging ... ok

failures:

---- integration::crud_lifecycle stdout ----

thread 'integration::crud_lifecycle' (20261) panicked at tests\\products.rs:40:18:
called \`Result::unwrap()\` on an \`Err\` value: "the database is unavailable"

failures:
    integration::crud_lifecycle

test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.20s
`;

test("Rust's test harness is read from its text output: suites per test file, statuses, pending, assertions with left and right", () => {
  const dir = tmp("pso-rust-libtest-"); dirs.push(dir);
  mkdirSync(join(dir, "tests"));
  writeFileSync(join(dir, "tests", "product_request.rs"), "// test\n\n\n\n\n");
  const suites = fromLibtest(OUTPUT, { project: "catalog", projectDir: dir, runtime: "rust" });
  assert.deepEqual(suites.map((s) => [s.name, s.file, s.tests.map((t) => `${t.name}=${t.status}`)]), [
    ["product_request", "tests/product_request.rs", ["a_valid_request_is_normalized=passed", "sorting_accepts_only_the_listed_fields=failed", "validate=incomplete", "slow_case=skipped"]],
    ["products", "tests/products.rs", ["integration::crud_lifecycle=failed", "integration::paging=passed"]],
  ]);
  const assertion = suites[0]!.tests[1]!.diagnostic!;
  assert.equal(assertion.code, "PSO_TEST_ASSERTION_FAILED");
  assert.equal(assertion.actual, "401");
  assert.equal(assertion.expected, "404");
  assert.deepEqual(assertion.location, { file: "tests/product_request.rs", line: 3, column: 5 });
  const panic = suites[1]!.tests[0]!.diagnostic!;
  assert.equal(panic.code, "PSO_TEST_UNEXPECTED_EXCEPTION");
  assert.match(panic.message, /called `Result::unwrap\(\)` on an `Err` value/);
  assert.match(suites[0]!.tests[2]!.output ?? "", /PENDING: write the scenario/);
  // a category plus a filter: the run selects by name, the report keeps the category's tests only
  const kept = fromLibtest(OUTPUT, { project: "catalog", projectDir: dir, runtime: "rust" }, (n) => n.includes("integration::"));
  assert.deepEqual(kept.map((s) => s.name), ["products"]);
});

test("pso test on a rust service: the category is the module, the filter and --failed map to libtest's own selection", () => {
  const t = { name: "catalog", kind: "service" as const, dir: ".", runtime: "rust", framework: "rust" };
  const base = { coverage: false, watch: false, reportDir: "r", runnerReportDir: "r", psoTesting: true };
  const harness = (p: ReturnType<typeof planFor>) => p.argv.slice(p.argv.indexOf("--") + 1);
  assert.deepEqual(harness(planFor(t, { ...base, category: "unit" })), ["--skip", "integration::", "--skip", "contract::", "--skip", "e2e::", "--color", "never"]);
  assert.deepEqual(harness(planFor(t, { ...base, category: "integration" })), ["integration::", "--color", "never"]);
  assert.deepEqual(harness(planFor(t, { ...base, category: "integration", filter: "paging" })), ["paging", "--skip", "contract::", "--skip", "e2e::", "--color", "never"]);
  assert.deepEqual(harness(planFor(t, { ...base, category: "unit", only: [{ suite: "products", name: "integration::paging" }] })), ["--exact", "integration::paging", "--color", "never"]);
  const unit = planFor(t, { ...base, category: "unit", coverage: true });
  assert.equal(unit.fromOutput?.keep?.("integration::paging"), false);
  assert.equal(unit.fromOutput?.keep?.("products::request::tests::x"), true);
  assert.deepEqual(unit.unsupported, [], "coverage is supported");
});

test("pso test --coverage on a rust service: an instrumented build of its own, profiles in the run's folder, LCOV from llvm-tools", () => {
  const t = { name: "catalog", kind: "service" as const, dir: ".", runtime: "rust", framework: "rust" };
  const plan = planFor(t, { category: "unit", coverage: true, watch: false, reportDir: "r", runnerReportDir: "/work/.pso/test-results/1/unit", psoTesting: true, toolchainMode: "docker" });
  assert.equal(plan.runner, "cargo test (libtest, -C instrument-coverage)");
  assert.deepEqual(plan.env, { RUSTFLAGS: "-C instrument-coverage", LLVM_PROFILE_FILE: "/work/.pso/test-results/1/unit/profraw/pso-%p-%m.profraw", CARGO_TARGET_DIR: COVERAGE_TARGET_DIR });
  assert.ok(plan.collector && plan.coverage, "PSO collects the coverage after the run");
  assert.equal(planFor(t, { category: "unit", coverage: false, watch: false, reportDir: "r", runnerReportDir: "r", psoTesting: true }).collector, undefined);
  const saved = process.env["RUSTFLAGS"];
  process.env["RUSTFLAGS"] = "-C target-cpu=native";
  try { assert.equal(coverageEnv("r", "native")["RUSTFLAGS"], "-C target-cpu=native -C instrument-coverage", "the developer's flags are kept"); } finally { if (saved === undefined) delete process.env["RUSTFLAGS"]; else process.env["RUSTFLAGS"] = saved; }
  // cargo test --no-run --message-format=json: the test executables, nothing else
  const messages = [
    JSON.stringify({ reason: "compiler-artifact", target: { name: "catalog" }, profile: { test: false }, executable: null }),
    JSON.stringify({ reason: "compiler-artifact", target: { name: "catalog" }, profile: { test: true }, executable: "/work/target/pso-coverage/debug/deps/catalog-1" }),
    JSON.stringify({ reason: "compiler-artifact", target: { name: "products" }, profile: { test: true }, executable: "/work/target/pso-coverage/debug/deps/products-2" }),
    JSON.stringify({ reason: "compiler-artifact", target: { name: "catalog" }, profile: { test: false }, executable: "/work/target/pso-coverage/debug/catalog" }),
    "warning: unused import", JSON.stringify({ reason: "build-finished", success: true }),
  ].join("\n");
  assert.deepEqual(testExecutables(messages), ["/work/target/pso-coverage/debug/deps/catalog-1", "/work/target/pso-coverage/debug/deps/products-2"]);
  const ignored = new RegExp(IGNORED_FILES);
  for (const f of ["/work/.pso/vendor/cargo/crates/pso-core/src/lib.rs", "C:\\svc\\.pso\\vendor\\x.rs", "/work/tests/products.rs", "/cargo/registry/src/x/lib.rs", "C:\\Users\\u\\.cargo\\registry\\src\\x\\lib.rs", "/rustc/abc/library/core/src/lib.rs", "C:\\Users\\u\\.rustup\\toolchains\\x\\lib.rs"]) assert.ok(ignored.test(f), f);
  for (const f of ["/work/src/modules/products/service.rs", "C:\\svc\\src\\main.rs"]) assert.ok(!ignored.test(f), f);
});

test("pso test --watch on a rust service: PSO runs the tests again after a change, once per burst, never for build output", async () => {
  assert.ok(RUST_WATCHED.includes("src") && RUST_WATCHED.includes("Cargo.toml") && !RUST_WATCHED.includes("target"));
  for (const f of ["src/lib.rs", "tests/products.rs", "Cargo.toml"]) assert.ok(triggers(f), f);
  for (const f of ["target/debug/x", "src/.pso/x", "src/lib.rs~", "src/lib.rs.swp", "src/4913", ".git/index"]) assert.ok(!triggers(f), f);
  const dir = tmp("pso-rust-watch-"); dirs.push(dir);
  mkdirSync(join(dir, "src")); mkdirSync(join(dir, "target")); writeFileSync(join(dir, "src", "lib.rs"), "// 1\n"); writeFileSync(join(dir, "Cargo.toml"), "[package]\n");
  // a whole-second modification time: a Date read back from stat is rounded to the millisecond, the file system keeps less than that
  const stamp = new Date(Math.floor(Date.now() / 1000) * 1000 - 5000);
  utimesSync(join(dir, "Cargo.toml"), stamp, stamp);
  const runs: string[][] = [];
  const ac = new AbortController();
  let watching = 0;
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const until = async (ok: () => boolean, what: string) => { for (let i = 0; i < 100 && !ok(); i++) await wait(50); assert.ok(ok(), what); };
  const loop = watchLoop({ dir, paths: ["src", "Cargo.toml", "target", "missing"], signal: ac.signal, debounceMs: 150, run: async (changed) => { runs.push(changed); }, onWatching: () => { watching++; } });
  try {
  await until(() => watching === 1, "the first run, then the wait");
  writeFileSync(join(dir, "src", "lib.rs"), "// 2\n"); writeFileSync(join(dir, "src", "new.rs"), "// new\n");
  await until(() => runs.length === 2, "a burst of saves starts one run");
  assert.deepEqual(runs[0], [], "the first run is not caused by a change");
  assert.ok(runs[1]!.includes("src/lib.rs") && runs[1]!.includes("src/new.rs"), JSON.stringify(runs[1]));
  writeFileSync(join(dir, "target", "out.o"), "x");
  // an event that changed nothing (Windows reports a file Cargo merely read): same size, same modification time
  const toml = join(dir, "Cargo.toml");
  utimesSync(toml, stamp, stamp);
  await wait(600);
  assert.equal(runs.length, 2, "neither build output nor an unchanged file starts a run: " + JSON.stringify(runs));
  writeFileSync(toml, "[package]\nname = \"x\"\n");
  await until(() => runs.length === 3, "a real change of a watched file starts a run");
  assert.deepEqual(runs[2], ["Cargo.toml"]);
  } finally {
    ac.abort();
    await loop;
  }
});

test("Dispatch providers are recorded without new dependencies; make:client needs a contract; events are declared and contract-tested", async () => {
  const ws = await workspace("pso-rust-refuse-");
  assert.equal((await pso(ws, "create", "service", "catalog", "--runtime", "rust", "--experimental", "--no-lock")).code, 0);
  // Kafka and RabbitMQ are the pso crate's own clients: recorded, nothing added to Cargo.toml
  const kafka = await pso(ws, "dispatch:install", "kafka", "--service", "catalog");
  assert.equal(kafka.code, 0, kafka.err);
  assert.deepEqual(readNativeDispatch(join(ws, "services", "catalog")), { provider: "kafka", enabled: false });
  assert.equal((await pso(ws, "dispatch:remove", "--service", "catalog")).code, 0);
  const rabbit = await pso(ws, "dispatch:install", "rabbitmq", "--service", "catalog");
  assert.equal(rabbit.code, 0, rabbit.err);
  assert.deepEqual(readNativeDispatch(join(ws, "services", "catalog")), { provider: "rabbitmq", enabled: false });
  const manifest = readFileSync(join(ws, "services", "catalog", "Cargo.toml"), "utf8");
  assert.equal(manifest.includes("lapin") || manifest.includes("rdkafka"), false);
  const client = await pso(ws, "make:client", "catalog", "--service", "catalog");
  assert.match(client.err, /No contract describes service "catalog"/);
  assert.equal((await pso(ws, "make:dispatch-event", "catalog.product-created", "--service", "catalog")).code, 0);
  const contract = await pso(ws, "make:test", "catalog.product-created", "--service", "catalog", "--type", "contract");
  assert.equal(contract.code, 0, contract.err);
  const text = readFileSync(join(ws, "services", "catalog", "tests", "contract_catalog_product_created.rs"), "utf8");
  assert.match(text, /^mod contract \{$/m);
  assert.match(text, /#\[ignore = "PENDING: /);
  const unit = await pso(ws, "make:test", "ListQuery", "--service", "catalog");
  assert.equal(unit.code, 0, unit.err);
  const generated = readFileSync(join(ws, "services", "catalog", "tests", "list_query.rs"), "utf8");
  assert.match(generated, /fn from_request\(\)/, "the methods of impl ListQuery only");
  assert.doesNotMatch(generated, /fn validate\(\)|fn parse_sort\(\)/);
  assert.match(generated, /Act: call app::modules::products::request::ListQuery::from_request/);
  // deny by default: a Rust service is wired when it starts through pso::Service
  assert.equal(nativeDenyByDefault(join(ws, "services", "catalog"), "rust"), undefined);
  const bare = tmp("pso-rust-bare-"); dirs.push(bare);
  mkdirSync(join(bare, "src")); writeFileSync(join(bare, "src", "main.rs"), "fn main() {}\n");
  assert.match(nativeDenyByDefault(bare, "rust") ?? "", /pso::Service/);
  // Studio finds the handlers of /products in the routes! table and the controller beside it
  assert.deepEqual(nativeHandlers(join(ws, "services", "catalog"), "rust", "products"), ["src/modules/products/routes.rs", "src/modules/products/controller.rs"]);
  assert.deepEqual(nativeHandlers(join(ws, "services", "catalog"), "rust", "orders"), []);
});

test("Dispatch in a rust service: redis installed in pso.dispatch.json, a consumer generated and listed, the outbox migration numbered", async () => {
  const ws = await workspace("pso-rust-dispatch-");
  assert.equal((await pso(ws, "create", "service", "catalog", "--runtime", "rust", "--experimental", "--no-lock")).code, 0);
  const svc = join(ws, "services", "catalog");
  const install = await pso(ws, "dispatch:install", "redis", "--service", "catalog");
  assert.equal(install.code, 0, install.err);
  assert.deepEqual(readNativeDispatch(svc), { provider: "redis", enabled: false });
  assert.equal(readFileSync(join(svc, "Cargo.toml"), "utf8").includes("redis"), false, "the pso crate carries the Redis client: no dependency is added");
  assert.equal((await pso(ws, "make:dispatch-event", "orders.placed", "--consume-only", "--service", "catalog")).code, 0);
  const handler = await pso(ws, "make:dispatch-handler", "orders.placed", "--service", "catalog", "--group", "catalog-orders");
  assert.equal(handler.code, 0, handler.err);
  const consumer = readFileSync(join(svc, "src", "consumers", "orders_placed.rs"), "utf8");
  assert.match(consumer, /dispatch\.handle\("orders\.placed", HandlerOptions \{ group: Some\("catalog-orders"\.to_owned\(\)\), \.\.HandlerOptions::default\(\) \}/);
  assert.match(readFileSync(join(svc, "src", "consumers", "mod.rs"), "utf8"), /^pub mod orders_placed;$/m);
  const registry = readFileSync(join(svc, "src", "app", "dispatch.rs"), "utf8");
  assert.match(registry, /^ {4}crate::consumers::orders_placed::register,\n {4}\/\/ pso:dispatch-consumers$/m);
  assert.deepEqual(nativeConsumers(svc, "rust"), [{ event: "orders.placed", target: "consumers::orders_placed", file: "src/consumers/orders_placed.rs", group: "catalog-orders" }]);
  assert.equal((await pso(ws, "make:dispatch-handler", "orders.placed", "--service", "catalog")).code, 1, "an existing consumer is not replaced without --force");
  const outbox = await pso(ws, "dispatch:outbox", "--service", "catalog");
  assert.equal(outbox.code, 0, outbox.err);
  assert.match(readFileSync(join(svc, "migrations", "V2__pso_outbox.sql"), "utf8"), /CREATE TABLE IF NOT EXISTS pso_outbox/);
  assert.equal(readNativeDispatch(svc)?.outbox, true);
  assert.equal(nativeDispatchEnv(svc)["PSO_DISPATCH_OUTBOX_ENABLED"], "true");
  assert.match((await pso(ws, "dispatch:outbox", "--service", "catalog")).out, /already has the outbox enabled/);
});

test("code shown on the Rust pages is the generated code of a service named catalog, line for line and in order", async () => {
  const ws = await workspace("pso-rust-doccode-");
  assert.equal((await pso(ws, "create", "service", "catalog", "--runtime", "rust", "--experimental", "--no-lock")).code, 0);
  const svc = join(ws, "services", "catalog");
  // the Dispatch page shows the consumer of orders.placed as make:dispatch-handler writes it
  for (const args of [["dispatch:install", "redis"], ["make:dispatch-event", "orders.placed", "--consume-only"], ["make:dispatch-handler", "orders.placed"]]) assert.equal((await pso(ws, ...args, "--service", "catalog")).code, 0, args.join(" "));
  const norm = (l: string) => l.trim().replace(/\s+/g, " ");
  const docs = join(import.meta.dirname, "..", "docs", "backends", "rust");
  const problems: string[] = [];
  let checked = 0;
  for (const page of readdirSync(docs)) {
    const text = readFileSync(join(docs, page), "utf8").replaceAll("\r\n", "\n");
    // a block titled with exactly a path of the service is that file; "(abridged)", "(generated)" and prose titles are not checked
    for (const m of text.matchAll(/```[a-z]+ title="((?:src|tests|migrations)\/[\w./-]+)"[^\n]*\n([\s\S]*?)\n```/g)) {
      const [, file, body] = m as unknown as [string, string, string];
      let real: string[];
      try { real = readFileSync(join(svc, ...file.split("/")), "utf8").replaceAll("\r\n", "\n").split("\n").map(norm); } catch { problems.push(`${page}: ${file} is not a generated file`); continue; }
      let at = 0;
      for (const line of body.split("\n").map(norm).filter((l) => l !== "" && l !== "..." && l !== "// ...")) {
        const k = real.findIndex((l, i) => i >= at && l === line);
        if (k < 0) { problems.push(`${page}: ${file}: "${line}" is not in the generated file (or out of order)`); break; }
        at = k + 1;
      }
      checked++;
    }
  }
  assert.deepEqual(problems, []);
  assert.ok(checked >= 8, `checked ${checked} code blocks`);
});

test("pso dev:token --service: the scopes of a Rust service's route tables, to call it directly; refused for another runtime", async () => {
  const ws = await workspace("pso-rust-token-");
  assert.equal((await pso(ws, "create", "service", "catalog", "--runtime", "rust", "--experimental", "--no-lock")).code, 0);
  assert.equal((await pso(ws, "create", "service", "billing", "--runtime", "fastapi", "--no-lock")).code, 0);
  const svc = join(ws, "services", "catalog");
  assert.deepEqual(rustServiceScopes(svc), ["products:read", "products:write"]);
  // a second module, a commented-out row and a role: only the scopes of the tables count
  mkdirSync(join(svc, "src", "modules", "orders"), { recursive: true });
  writeFileSync(join(svc, "src", "modules", "orders", "routes.rs"), [
    "pub fn routes() -> Router<State> {",
    "    pso::routes! {",
    "        scopes = [\"orders:read\"];",
    "        GET \"/orders\" scopes(\"orders:read\") roles(\"clerk\") => controller::list,",
    "        // POST \"/orders\" scopes(\"orders:write\") => controller::create,",
    "    }",
    "}",
  ].join("\n"));
  assert.deepEqual(rustServiceScopes(svc), ["orders:read", "products:read", "products:write"]);
  const r = await pso(ws, "dev:token", "--service", "catalog", "--json");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out).scopes, ["orders:read", "products:read", "products:write"]);
  const other = await pso(ws, "dev:token", "--service", "billing");
  assert.equal(other.code, 1);
  assert.match(other.err, /reads the route tables of a Rust service; "billing" is fastapi/);
  const both = await pso(ws, "dev:token", "--service", "catalog", "--scopes", "a");
  assert.match(both.err, /--scopes and --service both choose the scopes/);
  const unknown = await pso(ws, "dev:token", "--service", "nope");
  assert.match(unknown.err, /Unknown service "nope"/);
});
