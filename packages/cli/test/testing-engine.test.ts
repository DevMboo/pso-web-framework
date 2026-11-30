// PSO Testing engine: what a developer sees is derived from what the runner reported, never invented. Each test feeds a real report
// format (JUnit flavours, TRX, coverage formats) and checks the normalized result, the redaction and the exports.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePsoDiff, redact } from "@pso/testing/diff";
import { applyPhpunitEvents, fromJUnit, fromTrx, locate, type NormalizeContext } from "../src/testing/normalize.ts";
import { applyThreshold, fromClover, fromCobertura, fromJacoco, fromLcov } from "../src/testing/coverage.ts";
import { parseXml } from "../src/testing/xml.ts";
import { toHtml, toJUnit, saveRun, loadRun, listRunIds, lastFailed } from "../src/testing/export.ts";
import { renderReport } from "../src/testing/render.ts";
import { countsOf, EXIT_CODES, overallStatus, projectStatus, REPORT_SCHEMA, testId, zeroCounts, type ProjectResult, type TestReport } from "../src/testing/report.ts";
import { tmp } from "./helpers.ts";

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function project(): { dir: string; ctx: NormalizeContext } {
  const dir = tmp("pso-testing-engine-"); dirs.push(dir);
  mkdirSync(join(dir, "tests"), { recursive: true });
  writeFileSync(join(dir, "tests", "test_stock.py"), "def test_stock():\n    assert 1 == 2\n");
  mkdirSync(join(dir, "src", "test", "java", "com", "acme"), { recursive: true });
  writeFileSync(join(dir, "src", "test", "java", "com", "acme", "StockTests.java"), "class StockTests {}\n");
  return { dir, ctx: { project: "inventory", projectDir: dir, containerDir: "/work", runtime: "fastapi" } };
}

test("a PSO assertion failure carries its structured differences, whatever the runner printed around it", () => {
  const { ctx } = project();
  const marker = encodePsoDiff({ v: 1, message: "Objects differ", expected: '{"stock":100}', actual: '{"stock":80}', differences: [{ path: "$.stock", kind: "changed", expected: "100", actual: "80" }] });
  const xml = `<testsuites><testsuite name="pytest"><testcase classname="tests.test_stock" name="test_stock" time="0.012" file="tests/test_stock.py">
    <failure message="PsoAssertionError: Objects differ ${marker}">/work/tests/test_stock.py:2: PsoAssertionError</failure></testcase></testsuite></testsuites>`;
  const [s] = fromJUnit(xml, ctx);
  const t = s!.tests[0]!;
  assert.equal(t.status, "failed");
  assert.equal(t.durationMs, 12);
  assert.equal(t.diagnostic!.code, "PSO_TEST_ASSERTION_FAILED");
  assert.equal(t.diagnostic!.source, "pso-assertion");
  assert.deepEqual(t.diagnostic!.differences, [{ path: "$.stock", kind: "changed", expected: "100", actual: "80" }]);
  assert.deepEqual(t.diagnostic!.location, { file: "tests/test_stock.py", line: 2 }, "the container path /work is mapped back to the project");
  assert.doesNotMatch(t.diagnostic!.message, /PSO-DIFF/, "the transport marker never reaches the developer");
  assert.equal(t.id, testId("inventory", "tests.test_stock", "test_stock"), "ids are stable across runs");
});

test("an exception that is not an assertion is an unexpected exception, typed from the message when the runner gives no type", () => {
  const { ctx } = project();
  const [s] = fromJUnit(`<testsuite name="p"><testcase classname="tests.test_stock" name="test_lookup"><failure message="KeyError: 'sku'">tests/test_stock.py:2: KeyError</failure></testcase></testsuite>`, ctx);
  const d = s!.tests[0]!.diagnostic!;
  assert.equal(d.code, "PSO_TEST_UNEXPECTED_EXCEPTION");
  assert.equal(d.exception?.type, "KeyError");
});

test("native expected/actual text is used only when present, and fields that are not known are declared unavailable", () => {
  const { ctx } = project();
  const [junit] = fromJUnit(`<testsuite name="s"><testcase classname="com.acme.StockTests" name="reserves()"><failure type="org.opentest4j.AssertionFailedError" message="expected: &lt;100&gt; but was: &lt;80&gt;">org.opentest4j.AssertionFailedError: expected: &lt;100&gt; but was: &lt;80&gt;
	at com.acme.StockTests.reserves(StockTests.java:1)</failure></testcase></testsuite>`, ctx);
  const d = junit!.tests[0]!.diagnostic!;
  assert.equal(d.source, "runner-text");
  assert.equal(d.expected, "100"); assert.equal(d.actual, "80");
  assert.deepEqual(d.location, { file: "src/test/java/com/acme/StockTests.java", line: 1 }, "a Java frame resolves to the test source");
  const [bare] = fromJUnit(`<testsuite name="s"><testcase classname="x" name="y"><failure message="boom"></failure></testcase></testsuite>`, ctx);
  assert.deepEqual(bare!.tests[0]!.diagnostic!.unavailable, ["expected", "actual", "location"], "nothing is guessed");
});

test("skipped and incomplete are different: pending scenarios are incomplete, never passed", () => {
  const { ctx } = project();
  const [s] = fromJUnit(`<testsuite name="s">
    <testcase classname="a" name="todo"><skipped type="todo" message="todo: write the stock scenario"/></testcase>
    <testcase classname="a" name="incomplete"><skipped message="incomplete: write it"/></testcase>
    <testcase classname="a" name="skipped"><skipped message="requires Linux"/></testcase>
    <testcase classname="a" name="ok"/></testsuite>`, ctx);
  assert.deepEqual(s!.tests.map((t) => t.status), ["incomplete", "incomplete", "skipped", "passed"]);
  assert.equal(s!.tests[2]!.output, "requires Linux", "the reason is the runner's own");
  assert.deepEqual(countsOf([s!]), { total: 4, passed: 1, failed: 0, skipped: 1, cancelled: 0, incomplete: 2 });
});

test("what a runner's JUnit flavour loses is recovered from its own structured output, never guessed", () => {
  const { ctx } = project();
  // PHPUnit writes an incomplete test as a bare <skipped/>; its events log states it
  const [php] = fromJUnit(`<testsuite name="Tests\\Unit\\StockTest"><testcase name="testReserve" classname="Tests.Unit.StockTest"><skipped/></testcase><testcase name="testLinux" classname="Tests.Unit.StockTest"><skipped/></testcase></testsuite>`, ctx);
  applyPhpunitEvents([php!], "Test Marked Incomplete (Tests\\Unit\\StockTest::testReserve)\nincomplete: write the reserve scenario\nTest Skipped (Tests\\Unit\\StockTest::testLinux)\nrequires Linux\n");
  assert.deepEqual(php!.tests.map((t) => [t.status, t.output]), [["incomplete", "incomplete: write the reserve scenario"], ["skipped", "requires Linux"]]);
  // xunit.v3 names a case by its qualified method; Surefire prefixes an abort reason with the exception type
  const [cs] = fromJUnit(`<testsuite name="x"><testcase classname="Billing.Tests.StockTests" name="Billing.Tests.StockTests.Reserves"/></testsuite>`, ctx);
  assert.equal(cs!.tests[0]!.name, "Reserves");
  const [xunit] = fromJUnit(`<testsuite name="x"><testcase classname="Billing.Tests.ProductsApiTests" name="CrudLifecycle"><failure message="Assert.Equal() Failure: Values differ\\nExpected: Created\\nActual:   InternalServerError">at Billing.Tests.ProductsApiTests.CrudLifecycle() in /work/tests/X.cs:line 87</failure></testcase></testsuite>`, { ...ctx, runtime: "dotnet" });
  assert.deepEqual([xunit!.tests[0]!.diagnostic!.expected, xunit!.tests[0]!.diagnostic!.actual], ["Created", "InternalServerError"], "xunit's escaped line breaks are restored");
  const [java] = fromJUnit(`<testsuite name="x"><testcase classname="com.acme.StockTests" name="reserves()"><skipped message="org.opentest4j.TestAbortedException: incomplete: write it"/></testcase></testsuite>`, ctx);
  assert.deepEqual([java!.tests[0]!.status, java!.tests[0]!.output], ["incomplete", "incomplete: write it"]);
});

test("TRX outcomes map to the same statuses", () => {
  const { ctx } = project();
  const trx = `<TestRun><TestDefinitions><UnitTest id="1" name="Reserves"><TestMethod className="Billing.Tests.StockTests, Billing.Tests" name="Reserves"/></UnitTest>
    <UnitTest id="2" name="Later"><TestMethod className="Billing.Tests.StockTests" name="Later"/></UnitTest></TestDefinitions>
    <Results><UnitTestResult testId="1" outcome="Failed" duration="00:00:01.5"><Output><ErrorInfo><Message>Assert.Equal() Failure: Values differ
Expected: 100
Actual:   80</Message><StackTrace>at Billing.Tests.StockTests.Reserves()</StackTrace></ErrorInfo></Output></UnitTestResult>
    <UnitTestResult testId="2" outcome="NotExecuted"/></Results></TestRun>`;
  const [s] = fromTrx(trx, ctx);
  assert.equal(s!.name, "Billing.Tests.StockTests");
  assert.equal(s!.tests[0]!.durationMs, 1500);
  assert.equal(s!.tests[0]!.diagnostic!.code, "PSO_TEST_ASSERTION_FAILED");
  assert.equal(s!.tests[0]!.diagnostic!.expected, "100");
  assert.equal(s!.tests[1]!.status, "skipped");
});

test("locations never point outside the project or into dependencies", () => {
  const { dir, ctx } = project();
  mkdirSync(join(dir, "node_modules", "lib"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "lib", "index.js"), "");
  assert.equal(locate(`at f (${join(dir, "node_modules", "lib", "index.js")}:3:1)\nat g (C:/Windows/system32/x.js:1:1)`, ctx), undefined);
  assert.equal(locate("at ../../../etc/passwd.ts:1:1", ctx), undefined);
});

test("the XML reader never resolves a DOCTYPE or an external entity, and bounds its input", () => {
  const doc = parseXml(`<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><x>&e;</x>`);
  assert.equal(doc.children[0]!.name, "x");
  assert.equal(doc.children[0]!.text, "&e;", "the entity stays text: nothing is read");
  assert.throws(() => parseXml(`<a>${"<b/>".repeat(50)}</a>`, { maxNodes: 10 }));
});

test("coverage aggregates are sums of covered/total, and a metric a format lacks is unavailable, never zero", () => {
  const jacoco = fromJacoco(`<report name="c"><package name="com/acme"><sourcefile name="Stock.java"><line nr="3" mi="0" ci="2" mb="1" cb="1"/><line nr="4" mi="2" ci="0" mb="0" cb="0"/><counter type="LINE" missed="1" covered="1"/><counter type="BRANCH" missed="1" covered="1"/></sourcefile></package><counter type="LINE" missed="1" covered="1"/><counter type="BRANCH" missed="1" covered="1"/></report>`);
  assert.deepEqual(jacoco.lines, { covered: 1, total: 2, percent: 50 });
  assert.deepEqual(jacoco.branches, { covered: 1, total: 2, percent: 50 });
  const lcov = fromLcov("SF:src/a.ts\nDA:1,1\nDA:2,0\nLF:2\nLH:1\nend_of_record\nSF:src/b.ts\nDA:1,1\nDA:2,1\nDA:3,1\nDA:4,1\nLF:4\nLH:4\nend_of_record\n");
  assert.deepEqual(lcov.lines, { covered: 5, total: 6, percent: 83.33 }, "5/6, not the average of 50% and 100%");
  const clover = fromClover(`<coverage><project><file name="/work/app/Stock.php"><line num="3" type="stmt" count="1"/><line num="4" type="stmt" count="0"/><metrics statements="2" coveredstatements="1"/></file><metrics statements="2" coveredstatements="1"/></project></coverage>`);
  assert.equal(clover.lines?.percent, 50);
  assert.ok(clover.unavailable.includes("branches"));
  const cob = fromCobertura(`<coverage lines-valid="4" lines-covered="3" branches-valid="0" branches-covered="0"><packages><package><classes><class filename="app/x.py"><lines><line number="1" hits="1"/><line number="2" hits="1"/><line number="3" hits="1"/><line number="4" hits="0"/></lines></class></classes></package></packages></coverage>`);
  assert.equal(cob.lines?.percent, 75);
  assert.equal(applyThreshold(cob, { lines: 80 }).threshold?.met, false);
  assert.equal(applyThreshold(cob, { lines: 70 }).threshold?.met, true);
});

test("secrets are redacted everywhere a value can be shown", () => {
  assert.equal(redact("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl"), "Authorization: Bearer [redacted]");
  assert.doesNotMatch(redact("DB_URL=postgres://app:hunter2@db:5432/x password=hunter2"), /hunter2/);
  assert.doesNotMatch(redact("-----BEGIN PRIVATE KEY-----\nMIIEv\n-----END PRIVATE KEY-----"), /MIIEv/);
});

function report(p: Partial<ProjectResult> = {}): TestReport {
  const suites = p.suites ?? [{ name: "tests/stock.test.ts", file: "tests/stock.test.ts", tests: [
    { id: testId("gw", "tests/stock.test.ts", "reserves <stock>"), suite: "tests/stock.test.ts", name: "reserves <stock>", status: "failed" as const, durationMs: 3,
      diagnostic: { code: "PSO_TEST_ASSERTION_FAILED" as const, source: "pso-assertion" as const, message: "Objects differ <script>alert(1)</script>", expected: "100", actual: "80", differences: [{ path: "$.stock", kind: "changed" as const, expected: "100", actual: "80" }], location: { file: "tests/stock.test.ts", line: 7 } } },
    { id: testId("gw", "tests/stock.test.ts", "lists"), suite: "tests/stock.test.ts", name: "lists", status: "passed" as const, durationMs: 1 },
  ] }];
  const proj: ProjectResult = { project: "gw", kind: "orchestrator", runtime: "node", framework: "Node/TS", category: "unit", status: "failed", startedAt: "2026-11-29T00:00:00.000Z", finishedAt: "2026-11-29T00:00:01.000Z", durationMs: 1000,
    runner: { name: "node:test", command: "node --test", toolchain: "native", exitCode: 1 }, counts: countsOf(suites), suites, errors: [], ...p };
  proj.status = projectStatus(proj);
  return { schema: REPORT_SCHEMA, pso: "0.3.0", id: "20261129000000-abcdef12", workspace: "w", startedAt: proj.startedAt, finishedAt: proj.finishedAt, durationMs: 1000, status: overallStatus([proj]), request: { categories: ["unit"], projects: ["gw"], coverage: false }, counts: proj.counts, projects: [proj] };
}

test("the terminal report is readable without color, separates test failures from runner failures, and says how to reproduce", () => {
  const r = report();
  const text = renderReport(r, { color: false, verbose: false, cwdCommand: () => "pso test --orchestrator gw" });
  assert.doesNotMatch(text, /\u001b\[/, "no escape codes when color is off");
  assert.match(text, /PSO_TEST_ASSERTION_FAILED/);
  assert.match(text, /tests\/stock\.test\.ts:7/);
  assert.match(text, /\$\.stock/);
  assert.match(text, /Status:\s+FAILED/);
  assert.doesNotMatch(text, /runner or project failures/, "a failing assertion is not a runner failure");
  assert.match(text, /Reproduce: pso test --orchestrator gw/);
  const crashed = report({ suites: [], errors: [{ code: "PSO_TEST_COMPILATION_FAILED", source: "engine", message: "error TS2304: Cannot find name 'x'" }], runner: { name: "node:test", command: "node --test", toolchain: "native", exitCode: 1 } });
  assert.equal(crashed.status, "error");
  assert.match(renderReport(crashed, { color: false, verbose: false }), /1 project run\(s\) with runner or project failures/);
});

test("statuses and exit codes: failures 1, runner errors 3, nothing selected 4, cancelled 130; only-pending runs are never shown as PASSED", () => {
  assert.equal(EXIT_CODES[report().status], 1);
  const pendingOnly = report({ suites: [{ name: "s", tests: [{ id: "1", suite: "s", name: "x", status: "incomplete" }] }], runner: { name: "node:test", command: "node --test", toolchain: "native", exitCode: 0 } });
  assert.equal(pendingOnly.status, "passed");
  assert.match(renderReport(pendingOnly, { color: false, verbose: false }), /NOTHING FAILED, NOTHING PASSED/);
  const empty = report({ suites: [], counts: zeroCounts(), runner: { name: "node:test", command: "node --test", toolchain: "native", exitCode: 0 } });
  assert.equal(EXIT_CODES[empty.status], 4);
  assert.equal(EXIT_CODES[report({ errors: [{ code: "PSO_TEST_CANCELLED", source: "engine", message: "cancelled" }] }).status], 130);
});

test("JUnit and HTML exports escape every value; the HTML page runs no script", () => {
  const r = report();
  const junit = toJUnit(r);
  assert.doesNotMatch(junit, /<script>/);
  assert.match(junit, /reserves &lt;stock&gt;/);
  parseXml(junit);
  const html = toHtml(r);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("run history is kept per workspace, read back by id only, and feeds --failed", () => {
  const root = tmp("pso-testing-history-"); dirs.push(root);
  const r = report();
  saveRun(root, r);
  assert.deepEqual(listRunIds(root), [r.id]);
  assert.equal(loadRun(root, r.id)?.counts.failed, 1);
  assert.equal(loadRun(root, "../../etc/passwd"), undefined, "an id is never a path");
  const failed = lastFailed(root);
  assert.equal(failed?.runId, r.id);
  assert.deepEqual(failed?.tests.get("gw")?.map((t) => t.name), ["reserves <stock>"]);
});
