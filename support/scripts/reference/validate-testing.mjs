#!/usr/bin/env node
// PSO Testing acceptance: a fresh workspace with every project type (Spring Boot, ASP.NET Core, Laravel, FastAPI, Django, the orchestrator,
// and a FEI and a MEI in React, Vue and Angular), then real scenarios injected into each project and checked through `pso test`:
// baseline, structured assertion failure, unexpected exception, location, skipped and pending, redaction, filter, --failed, coverage,
// JSON and JUnit exports, exit codes, compile failure, empty selection, missing dependencies, runner crash, timeout and cancellation
// (with container cleanup), idempotent testing:install that keeps developer tests, and test dependencies kept out of production.
// Usage: node support/scripts/reference/validate-testing.mjs <parent-dir> [--reuse] [--only <project,...>] [--out <evidence.json>]
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const PSO = join(REPO, "packages", "cli", "bin", "pso.js");
const argv = process.argv.slice(2);
const parent = resolve(argv[0] ?? ".");
const flag = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const reuse = argv.includes("--reuse");
const only = flag("--only")?.split(",");
const OUT = resolve(flag("--out") ?? join(REPO, "support", "docs", "implementation", "evidence", "v030", "testing", "acceptance.json"));
const root = join(parent, "ta");
const SECRET = "abcdefghijklmnopqrstuv1234567890";

function pso(cwd, args, { timeout = 1_800_000, env = {} } = {}) {
  const r = spawnSync(process.execPath, [PSO, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", PSO_NO_BROWSER: "1", ...env }, timeout, maxBuffer: 256 * 1024 * 1024 });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}
function must(cwd, args) { const r = pso(cwd, args); if (r.code !== 0) { console.error(`pso ${args.join(" ")} failed (${r.code})\n${r.out}\n${r.err}`); process.exit(1); } return r; }
const json = (r) => { try { return JSON.parse(r.out); } catch { return undefined; } };
const write = (f, s) => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, s); };

// ------------------------------------------------------------------------------------------------ the workspace
const PROJECTS = [
  { name: "catalog", kind: "service", runtime: "spring-boot" }, { name: "billing", kind: "service", runtime: "dotnet" },
  { name: "inventory", kind: "service", runtime: "laravel" }, { name: "intel", kind: "service", runtime: "fastapi" },
  { name: "reports", kind: "service", runtime: "django" }, { name: "gateway", kind: "orchestrator", runtime: "node" },
  { name: "fei-re", kind: "fei", runtime: "react" }, { name: "mei-products", kind: "mei", runtime: "react" },
  { name: "fei-vu", kind: "fei", runtime: "vue" }, { name: "mei-catalog", kind: "mei", runtime: "vue" },
  { name: "fei-ng", kind: "fei", runtime: "angular" }, { name: "mei-orders", kind: "mei", runtime: "angular" },
].filter((p) => !only || only.includes(p.name));

if (!reuse || !existsSync(join(root, "pso.workspace.json"))) {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  mkdirSync(parent, { recursive: true });
  must(parent, ["create", "workspace", "ta"]);
  must(root, ["create", "service", "catalog"]);
  must(root, ["create", "service", "billing", "--runtime", "dotnet"]);
  must(root, ["create", "service", "inventory", "--runtime", "laravel"]);
  must(root, ["create", "service", "intel", "--runtime", "fastapi"]);
  must(root, ["create", "service", "reports", "--runtime", "django"]);
  must(root, ["create", "orchestrator", "gateway", "--runtime", "pso"]);
  must(root, ["create", "fei", "re"]);
  must(root, ["create", "fei", "vu", "--framework", "vue"]);
  must(root, ["create", "fei", "ng", "--framework", "angular"]);
  must(root, ["create", "mei", "products", "--framework", "react", "--host", "fei-re", "--register"]);
  must(root, ["create", "mei", "catalog", "--framework", "vue", "--host", "fei-vu", "--register"]);
  must(root, ["create", "mei", "orders", "--framework", "angular", "--host", "fei-ng", "--register"]);
  must(root, ["frontend:install"]);
  const gw = spawnSync("npm", ["install", "--no-audit", "--no-fund"], { cwd: join(root, dirOf({ name: "gateway", kind: "orchestrator" })), shell: process.platform === "win32", encoding: "utf8" });
  if (gw.status !== 0) { console.error(gw.stderr); process.exit(1); }
}
function dirOf(p) {
  const ws = JSON.parse(readFileSync(join(root, "pso.workspace.json"), "utf8"));
  const decl = [...ws.services, ...(ws.frontends ?? [])].find((x) => x.name === p.name);
  if (!decl) throw new Error(`${p.name} is not in the workspace`);
  return decl.path;
}
const sel = (p) => [`--${p.kind}`, p.name];

// ------------------------------------------------------------------------------------------------ injected scenarios, per runtime
const NODE_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { assertEquals, pending } from "@pso/testing";

test("structured failure", () => {
  assertEquals({ stock: 80, sku: "KB-1" }, { stock: 100, sku: "KB-1" });
});
test("unexpected exception", () => {
  const order: { lines?: { qty: number }[] } = {};
  assert.equal(order.lines![0]!.qty, 1);
});
test("passes too", () => { assert.equal(1 + 1, 2); });
test("skipped", { skip: "requires Linux" }, () => {});
test("pending one", (t) => { pending(t, "write the reserve scenario"); });
test("leaks a secret", () => { throw new Error("Authorization: Bearer ${SECRET}"); });
`;
function scenario(p) {
  const d = join(root, dirOf(p));
  switch (p.runtime) {
    case "spring-boot": {
      const pkg = /^package\s+([\w.]+);/m.exec(readFileSync(readdirSync(join(d, "src", "main", "java"), { recursive: true }).map((f) => join(d, "src", "main", "java", String(f))).find((f) => f.endsWith("Application.java")), "utf8"))[1];
      return { dir: d, file: join(d, "src", "test", "java", ...pkg.split("."), "AcceptanceTests.java"), filterAll: "AcceptanceTests", filterOne: "passesToo", content: `package ${pkg};

import static com.pso.test.PsoAssert.assertStructure;
import static com.pso.test.PsoAssert.pending;

import java.util.Map;
import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.Test;

class AcceptanceTests {

    @Test
    void structuredFailure() {
        assertStructure(Map.of("stock", 100, "sku", "KB-1"), Map.of("stock", 80, "sku", "KB-1"));
    }

    @Test
    void unexpectedException() {
        Map<String, Integer> stock = Map.of();
        stock.get("KB-1").intValue();
    }

    @Test
    void passesToo() {
    }

    @Test
    @Disabled("requires Linux")
    void skipped() {
    }

    @Test
    void pendingOne() {
        pending("write the reserve scenario");
    }

    @Test
    void leaksASecret() {
        throw new AssertionError("Authorization: Bearer ${SECRET}");
    }
}
`, broken: [join(d, "src", "test", "java", ...pkg.split("."), "BrokenTests.java"), `package ${pkg};\nclass BrokenTests { int x = ; }\n`], slow: [join(d, "src", "test", "java", ...pkg.split("."), "SlowTests.java"), `package ${pkg};\nclass SlowTests { @org.junit.jupiter.api.Test void slow() throws Exception { Thread.sleep(600_000); } }\n`] };
    }
    case "dotnet": {
      const tp = readdirSync(join(d, "tests")).find((x) => x.endsWith(".Tests"));
      return { dir: d, file: join(d, "tests", tp, "AcceptanceTests.cs"), filterAll: "AcceptanceTests", filterOne: "PassesToo", content: `using System.Collections.Generic;
using Pso.Testing;
using Xunit;

namespace ${tp};

public sealed class AcceptanceTests
{
    [Fact]
    public void StructuredFailure() => PsoAssert.Equivalent(new { stock = 100, sku = "KB-1" }, new { stock = 80, sku = "KB-1" });

    [Fact]
    public void UnexpectedException()
    {
        var stock = new Dictionary<string, int>();
        _ = stock["KB-1"];
    }

    [Fact]
    public void PassesToo() => Assert.Equal(2, 1 + 1);

    [Fact(Skip = "requires Linux")]
    public void Skipped() { }

    [Fact(Skip = "incomplete: write the reserve scenario")]
    public void PendingOne() { }

    [Fact]
    public void LeaksASecret() => Assert.Fail("Authorization: Bearer ${SECRET}");
}
`, broken: [join(d, "tests", tp, "BrokenTests.cs"), "public class BrokenTests { int x = ; }\n"], slow: [join(d, "tests", tp, "SlowTests.cs"), `namespace ${tp}; public sealed class SlowTests { [Xunit.Fact] public void Slow() => System.Threading.Thread.Sleep(600_000); }\n`] };
    }
    case "laravel":
      return { dir: d, file: join(d, "tests", "Unit", "AcceptanceTest.php"), filterAll: "AcceptanceTest", filterOne: "testPassesToo", content: `<?php

namespace Tests\\Unit;

use PHPUnit\\Framework\\TestCase;
use Pso\\Testing\\PsoAssertions;

final class AcceptanceTest extends TestCase
{
    use PsoAssertions;

    public function testStructuredFailure(): void
    {
        $this->assertStructure(['stock' => 100, 'sku' => 'KB-1'], ['stock' => 80, 'sku' => 'KB-1']);
    }

    public function testUnexpectedException(): void
    {
        throw new \\RuntimeException('the stock service is gone');
    }

    public function testPassesToo(): void
    {
        $this->assertSame(2, 1 + 1);
    }

    public function testSkipped(): void
    {
        $this->markTestSkipped('requires Linux');
    }

    public function testPendingOne(): void
    {
        $this->pending('write the reserve scenario');
    }

    public function testLeaksASecret(): void
    {
        $this->fail('Authorization: Bearer ${SECRET}');
    }
}
`, broken: [join(d, "tests", "Unit", "BrokenTest.php"), "<?php\nnamespace Tests\\Unit;\nfinal class BrokenTest extends \\PHPUnit\\Framework\\TestCase { public function testX(): void { $x = ; } }\n"], slow: [join(d, "tests", "Unit", "SlowTest.php"), "<?php\nnamespace Tests\\Unit;\nfinal class SlowTest extends \\PHPUnit\\Framework\\TestCase { public function testSlow(): void { sleep(600); $this->assertTrue(true); } }\n"] };
    case "fastapi": case "django": {
      const tdir = p.runtime === "django" ? join(d, "products", "tests") : join(d, "tests");
      return { dir: d, file: join(tdir, "test_acceptance.py"), filterAll: "acceptance", filterOne: "passes_too", content: `import pytest

from pso_testing import assert_equals, pending


def test_structured_failure() -> None:
    assert_equals({"stock": 80, "sku": "KB-1"}, {"stock": 100, "sku": "KB-1"})


def test_unexpected_exception() -> None:
    stock: dict[str, int] = {}
    assert stock["KB-1"] == 1


def test_passes_too() -> None:
    assert 1 + 1 == 2


@pytest.mark.skip(reason="requires Linux")
def test_skipped() -> None:
    pass


def test_pending_one() -> None:
    pending("write the reserve scenario")


def test_leaks_a_secret() -> None:
    raise AssertionError("Authorization: Bearer ${SECRET}")
`, broken: [join(tdir, "test_broken.py"), "def test_x(:\n    pass\n"], slow: [join(tdir, "test_slow.py"), "import time\n\n\ndef test_slow() -> None:\n    time.sleep(600)\n"], crash: [join(tdir, "test_crash.py"), "import os\n\n\ndef test_crash() -> None:\n    os._exit(3)\n"] };
    }
    default: {
      const tdir = join(d, p.kind === "orchestrator" ? "tests" : "test");
      return { dir: d, file: join(tdir, "acceptance.test.ts"), filterAll: "", filterOne: "passes too", content: NODE_TEST, broken: [join(tdir, "broken.test.ts"), "const x: number = ;\n"], slow: [join(tdir, "slow.test.ts"), `import { test } from "node:test";\ntest("slow", async () => { await new Promise((r) => setTimeout(r, 600_000)); });\n`], crash: [join(tdir, "crash.test.ts"), "process.exit(7);\n"] };
    }
  }
}

// ------------------------------------------------------------------------------------------------ checks
const results = [];
const check = (project, name, ok, detail = "") => { results.push({ project, check: name, ok: !!ok, ...(detail ? { detail: String(detail).slice(0, 400) } : {}) }); console.log(`${ok ? "PASS" : "FAIL"}  ${project.padEnd(13)} ${name}${detail && !ok ? `  (${String(detail).slice(0, 200)})` : ""}`); };
const allTests = (rep) => rep.projects.flatMap((p) => p.suites.flatMap((s) => s.tests));
const run = (p, extra = []) => { const r = pso(root, ["test", ...sel(p), "--json", ...extra]); return { r, rep: json(r) }; };
const containersOf = (id) => (spawnSync("docker", ["ps", "-aq", "--filter", `name=^pso-test-${id}-`], { encoding: "utf8" }).stdout ?? "").trim();
const hashTests = () => {
  const out = {};
  for (const p of PROJECTS) {
    const d = join(root, dirOf(p));
    for (const f of readdirSync(d, { recursive: true }).map(String)) {
      if (/node_modules|vendor[\\/]|[\\/]bin[\\/]|[\\/]obj[\\/]|target[\\/]|\.venv|\.pso/.test(f)) continue;
      if (!/(^|[\\/])(tests?)[\\/]/.test(f) || !statSync(join(d, f)).isFile()) continue;
      out[`${p.name}/${f}`] = createHash("sha256").update(readFileSync(join(d, f))).digest("hex");
    }
  }
  return out;
};

for (const p of PROJECTS) {
  const s = scenario(p);
  // 1. baseline: the template's own tests pass, unit only
  const base = run(p);
  check(p.name, "baseline: the generated project's tests pass", base.r.code === 0 && base.rep?.status === "passed" && base.rep.counts.total > 0, `exit ${base.r.code} ${base.rep?.status} ${JSON.stringify(base.rep?.counts)} ${base.rep ? "" : base.r.out.slice(-300) + base.r.err.slice(-300)}`);
  // 2. the scenarios
  write(s.file, s.content);
  const sc = run(p, s.filterAll ? ["--filter", s.filterAll] : []);
  const tests = sc.rep ? allTests(sc.rep) : [];
  const by = (re) => tests.find((t) => re.test(t.name));
  const sf = by(/structured.?failure/i), ue = by(/unexpected.?exception/i), pt = by(/passes.?too/i), sk = by(/^(test_?)?skipped$/i), pe = by(/pending.?one/i), lk = by(/leaks.?a.?secret/i);
  check(p.name, "a failing assertion makes the run fail with exit code 1", sc.r.code === 1 && sc.rep?.status === "failed", `exit ${sc.r.code} ${sc.rep?.status}`);
  check(p.name, "structured failure: PSO_TEST_ASSERTION_FAILED with the differing path, expected and actual", sf?.status === "failed" && sf.diagnostic?.code === "PSO_TEST_ASSERTION_FAILED" && sf.diagnostic?.differences?.some((x) => x.path.includes("stock") && x.expected === "100" && x.actual === "80"), JSON.stringify(sf?.diagnostic ?? sf)?.slice(0, 300));
  check(p.name, "structured failure: the location is the test file and line", sf?.diagnostic?.location?.file && s.file.replace(/\\/g, "/").endsWith(sf.diagnostic.location.file) && Number.isInteger(sf.diagnostic.location.line), JSON.stringify(sf?.diagnostic?.location));
  check(p.name, "an exception the test did not expect is PSO_TEST_UNEXPECTED_EXCEPTION with its type", ue?.status === "failed" && ue.diagnostic?.code === "PSO_TEST_UNEXPECTED_EXCEPTION" && !!ue.diagnostic?.exception?.type, JSON.stringify(ue?.diagnostic)?.slice(0, 300));
  check(p.name, "a passing test passes", pt?.status === "passed", pt?.status);
  check(p.name, "a skipped test is skipped with its reason", sk?.status === "skipped" && /requires Linux/.test(sk.output ?? ""), JSON.stringify(sk));
  check(p.name, "a pending test is incomplete, never passed", pe?.status === "incomplete" && sc.rep.counts.incomplete >= 1, JSON.stringify(pe));
  check(p.name, "a secret in a failure message is redacted from the report", lk?.status === "failed" && !sc.r.out.includes(SECRET), lk ? "" : "test not found");
  // 3. filter and --failed
  const one = run(p, ["--filter", s.filterOne]);
  check(p.name, "--filter runs only the matching test", one.rep && allTests(one.rep).length === 1 && allTests(one.rep)[0].status === "passed" && one.r.code === 0, `exit ${one.r.code} ${JSON.stringify(one.rep?.counts)}`);
  run(p, s.filterAll ? ["--filter", s.filterAll] : []);
  const failed = run(p, ["--failed"]);
  const fnames = failed.rep ? allTests(failed.rep).map((t) => t.name) : [];
  check(p.name, "--failed re-runs only the tests that failed", failed.rep && fnames.length === 3 && failed.rep.counts.failed === 3, `${failed.r.code} ${JSON.stringify(fnames)} ${failed.r.out.slice(0, 200)}`);
  // 4. exports
  const id = sc.rep?.id;
  if (id) {
    const junitFile = join(parent, "exports", `${p.name}.xml`);
    const ex = pso(root, ["test:report", id, "--report", "junit", "--out", junitFile]);
    const xml = existsSync(junitFile) ? readFileSync(junitFile, "utf8") : "";
    check(p.name, "the recorded run exports as JUnit XML with the same counts", ex.code === 0 && xml.startsWith("<?xml") && xml.includes(`failures="${sc.rep.counts.failed}"`) && !xml.includes(SECRET), `${ex.code} ${xml.slice(0, 160)}`);
    check(p.name, "the JSON report is the versioned schema with stable ids", sc.rep.schema === "pso.test-report/1" && tests.every((t) => /^[0-9a-f]{16}$/.test(t.id)));
  }
  rmSync(s.file, { force: true });
  // 5. coverage
  const cov = run(p, ["--coverage"]);
  const c = cov.rep?.projects[0]?.coverage;
  check(p.name, "--coverage reports the tool's real numbers (or says unavailable)", cov.r.code === 0 && c && (c.lines ? c.lines.total > 0 && c.lines.covered <= c.lines.total : Array.isArray(c.unavailable)), JSON.stringify(c ? { format: c.format, lines: c.lines, unavailable: c.unavailable, reason: c.reason } : cov.r.out.slice(-300)));
  // 6. empty selection
  const none = run(p, ["--filter", "zznotesthasthisname"]);
  check(p.name, "an empty selection is exit code 4, never passed", none.r.code === 4 && none.rep?.status === "no-tests", `exit ${none.r.code} ${none.rep?.status}`);
  // 7. compile failure
  write(s.broken[0], s.broken[1]);
  const br = run(p);
  const diags = br.rep ? [...br.rep.projects.flatMap((x) => x.errors), ...allTests(br.rep).map((t) => t.diagnostic).filter(Boolean)] : [];
  check(p.name, "a compile error is reported (PSO_TEST_COMPILATION_FAILED), never passed", br.r.code !== 0 && br.rep?.status !== "passed" && diags.some((x) => x.code === "PSO_TEST_COMPILATION_FAILED"), `exit ${br.r.code} ${br.rep?.status} ${diags.map((x) => x.code).join(",")}`);
  rmSync(s.broken[0], { force: true });
  // 8. runner crash (where a test can kill its own runner)
  if (s.crash) {
    write(s.crash[0], s.crash[1]);
    const cr = run(p, ["--filter", "crash"]);
    check(p.name, "a runner that crashes is a failure, never passed", cr.r.code !== 0 && cr.rep?.status !== "passed", `exit ${cr.r.code} ${cr.rep?.status} ${JSON.stringify(cr.rep?.projects[0]?.errors?.map((e) => e.code))}`);
    rmSync(s.crash[0], { force: true });
  }
}

// ------------------------------------------------------------------------------------------------ timeout and cancellation, with cleanup
for (const name of ["gateway", "intel"].filter((n) => PROJECTS.some((p) => p.name === n))) {
  const p = PROJECTS.find((x) => x.name === name), s = scenario(p);
  write(s.slow[0], s.slow[1]);
  const started = Date.now();
  const to = run(p, ["--filter", "slow", "--timeout", "20"]);
  const id = to.rep?.id;
  check(name, "a runner that exceeds --timeout is stopped: exit 3, PSO_TEST_TIMEOUT", to.r.code === 3 && to.rep?.projects[0]?.errors.some((e) => e.code === "PSO_TEST_TIMEOUT") && Date.now() - started < 300_000, `exit ${to.r.code} ${JSON.stringify(to.rep?.projects[0]?.errors?.map((e) => e.code))} ${Math.round((Date.now() - started) / 1000)} s`);
  if (id) check(name, "after a timeout no toolchain container of the run is left", containersOf(id) === "", containersOf(id));
  rmSync(s.slow[0], { force: true });
}
{
  const p = PROJECTS.find((x) => x.name === "intel");
  if (p) {
    const s = scenario(p);
    write(s.slow[0], s.slow[1]);
    const { startStudio } = await import(pathToFileURL(join(REPO, "packages", "cli", "dist", "studio.js")).href);
    const studio = await startStudio({ root, testing: true });
    const base = `http://127.0.0.1:${studio.port}`;
    const cookie = (await fetch(`${base}/?t=${studio.token}`, { redirect: "manual" })).headers.get("set-cookie").split(";")[0];
    const H = { cookie, origin: base, "x-pso-studio": "1", "content-type": "application/json" };
    const st = await fetch(`${base}/api/testing/start`, { method: "POST", headers: H, body: JSON.stringify({ project: "intel", filter: "slow" }) });
    let live;
    for (let i = 0; i < 240; i++) { live = (await (await fetch(`${base}/api/testing/live?since=0`, { headers: { cookie } })).json()).live; if (live?.projects?.[0]?.status === "running") break; await new Promise((r) => setTimeout(r, 500)); }
    await new Promise((r) => setTimeout(r, 8000)); // the runner (and its container, when the toolchain is Docker) is up
    const cancel = await fetch(`${base}/api/testing/cancel`, { method: "POST", headers: H, body: "{}" });
    for (let i = 0; i < 120; i++) { live = (await (await fetch(`${base}/api/testing/live?since=0`, { headers: { cookie } })).json()).live; if (live?.finished) break; await new Promise((r) => setTimeout(r, 500)); }
    check("intel", "Studio: a run is started (202) and cancelled (200); it ends as cancelled", st.status === 202 && cancel.status === 200 && live?.finished && live.cancelled === true, JSON.stringify({ st: st.status, cancel: cancel.status, finished: live?.finished, status: live?.status }));
    await new Promise((r) => setTimeout(r, 3000));
    check("intel", "after cancelling, no runner container of the run is left", live?.id ? containersOf(live.id) === "" : false, live?.id ? containersOf(live.id) : "no run id");
    await studio.close();
    rmSync(s.slow[0], { force: true });
  }
}

// ------------------------------------------------------------------------------------------------ missing dependencies
{
  const p = PROJECTS.find((x) => x.name === "mei-products");
  if (p) {
    const nm = join(root, dirOf(p), "node_modules"), moved = `${nm}.away`;
    renameSync(nm, moved);
    try {
      const r = run(p);
      check(p.name, "dependencies not installed: PSO_TEST_DEPENDENCY_MISSING, exit 3, with the command to fix it", r.r.code === 3 && r.rep?.projects[0]?.errors.some((e) => e.code === "PSO_TEST_DEPENDENCY_MISSING" && /frontend:install/.test(e.hint ?? "")), `exit ${r.r.code} ${JSON.stringify(r.rep?.projects[0]?.errors)}`);
    } finally { renameSync(moved, nm); }
  }
}

// ------------------------------------------------------------------------------------------------ testing:install on these projects: idempotent, developer tests kept
{
  const before = hashTests();
  const i1 = pso(root, ["testing:install", "--all"]);
  const i2 = pso(root, ["testing:install", "--all"]);
  const after = hashTests();
  const changed = Object.keys(before).filter((k) => before[k] !== after[k]);
  const projects = (i2.out.match(/^[a-z][\w-]* \(/gm) ?? []).length;
  check("workspace", "testing:install on projects that have PSO Testing changes nothing (twice)", i1.code === 0 && i2.code === 0 && (i2.out.match(/already installed: nothing to change/g) ?? []).length === projects && projects >= PROJECTS.length, `${i1.code}/${i2.code} ${projects} projects\n${i2.out.slice(0, 300)}`);
  check("workspace", "no developer test file was changed by testing:install", Object.keys(before).length > 0 && changed.length === 0, changed.join(", "));
}

// ------------------------------------------------------------------------------------------------ test dependencies stay out of production
{
  const read = (p, f) => { try { return readFileSync(join(root, dirOf(p), f), "utf8"); } catch { return ""; } };
  // services get their Dockerfile at creation; the orchestrator's comes from `pso docker:init`
  if (PROJECTS.some((p) => p.kind === "orchestrator") && !existsSync(join(root, dirOf(PROJECTS.find((p) => p.kind === "orchestrator")), "Dockerfile"))) pso(root, ["docker:init"]);
  for (const p of PROJECTS) {
    let ok = false, why = "";
    if (p.runtime === "spring-boot") { const pom = read(p, "pom.xml"); ok = /<artifactId>pso-test<\/artifactId>\s*(<version>[^<]*<\/version>\s*)?<scope>test<\/scope>/.test(pom); why = "pso-test has scope test"; }
    else if (p.runtime === "dotnet") { const d = join(root, dirOf(p)); const src = readdirSync(join(d, "src"), { recursive: true }).map(String).filter((f) => f.endsWith(".csproj")).map((f) => readFileSync(join(d, "src", f), "utf8")).join(""); const tst = readdirSync(join(d, "tests"), { recursive: true }).map(String).filter((f) => f.endsWith(".csproj")).map((f) => readFileSync(join(d, "tests", f), "utf8")).join(""); ok = !/Pso\.Testing/.test(src) && /Pso\.Testing/.test(tst) && /dotnet publish[^\n]*src/.test(read(p, "Dockerfile") || "dotnet publish src"); why = "Pso.Testing only in tests/*.csproj; the image publishes src/"; }
    else if (p.runtime === "laravel") { const cj = JSON.parse(read(p, "composer.json")); ok = !!cj["require-dev"]?.["pso/testing"] && !cj.require?.["pso/testing"] && /--no-dev/.test(read(p, "Dockerfile")); why = "pso/testing in require-dev; the image installs --no-dev"; }
    else if (p.runtime === "fastapi" || p.runtime === "django") { const py = read(p, "pyproject.toml"); const deps = /\ndependencies\s*=\s*\[([\s\S]*?)\]/.exec(py)?.[1] ?? ""; ok = !/pso-testing/.test(deps) && /dev\s*=\s*\[[\s\S]*pso-testing/.test(py) && /--no-dev/.test(read(p, "Dockerfile")); why = "pso-testing in the dev group; the image syncs --no-dev"; }
    else { const pj = JSON.parse(read(p, "package.json")); ok = !!pj.devDependencies?.["@pso/testing"] && !pj.dependencies?.["@pso/testing"] && (p.kind !== "orchestrator" || /--omit=dev/.test(read(p, "Dockerfile"))); why = p.kind === "orchestrator" ? "@pso/testing in devDependencies; the image installs --omit=dev" : "@pso/testing in devDependencies; a frontend ships its built static files only"; }
    check(p.name, `test dependencies are not production dependencies (${why})`, ok);
  }
}

const passed = results.filter((r) => r.ok).length;
write(OUT, `${JSON.stringify({ kind: "pso-testing-acceptance", pso: "0.3.0", node: process.version, platform: process.platform, at: new Date().toISOString(), projects: PROJECTS.map((p) => ({ name: p.name, kind: p.kind, runtime: p.runtime })), passed, failed: results.length - passed, results }, null, 2)}\n`);
console.log(`\n${passed}/${results.length} checks passed -> ${OUT}`);
process.exit(passed === results.length ? 0 : 1);
