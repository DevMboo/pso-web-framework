import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { startStudio, type Studio } from "../src/studio.ts";
import { pso, tmp } from "./helpers.ts";

/**
 * The Testing Center of Studio: reading (projects, history, runs, source excerpts) is always available and bounded to the workspace;
 * running and cancelling are off unless Studio was started with --testing, guarded like every Studio operation, and a run is the real
 * `pso test --events` command (its report lands in the same history the CLI reads).
 */
const studios: Studio[] = []; after(async () => { for (const s of studios) await s.close(); });
async function workspace() {
  const base = tmp("pso-studio-testing-");
  assert.equal((await pso(base, "create", "workspace", "shop", "--layout", "flat")).code, 0);
  const root = join(base, "shop");
  assert.equal((await pso(root, "create", "orchestrator", "gateway", "--runtime", "pso")).code, 0);
  return root;
}
interface Res { status: number; body: any; headers: Record<string, string | string[] | undefined> }
function call(s: Studio, method: string, path: string, o: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Res> {
  return new Promise((res, rej) => {
    const data = o.body === undefined ? undefined : JSON.stringify(o.body);
    const r = request({ host: "127.0.0.1", port: s.port, method, path, headers: { host: `127.0.0.1:${s.port}`, ...(o.cookie ? { cookie: o.cookie } : {}), ...(data ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(data)) } : {}), ...(o.headers ?? {}) } }, (x) => { const c: Buffer[] = []; x.on("data", (b: Buffer) => c.push(b)); x.on("end", () => { let b: unknown = Buffer.concat(c).toString(); try { b = JSON.parse(b as string); } catch { /* text */ } res({ status: x.statusCode ?? 0, body: b, headers: x.headers }); }); });
    r.on("error", rej); if (data) r.write(data); r.end();
  });
}
const cookieOf = async (s: Studio): Promise<string> => { const r = await call(s, "GET", `/?t=${s.token}`); return String((r.headers["set-cookie"] as string[])[0]).split(";")[0]!; };
const post = (s: Studio, c: string, path: string, body: unknown, headers: Record<string, string> = {}) => call(s, "POST", path, { cookie: c, body, headers: { origin: `http://127.0.0.1:${s.port}`, "x-pso-studio": "1", ...headers } });

test("read-only by default: projects and history are shown, running is refused with the flag to use", async () => {
  const root = await workspace();
  const s = await startStudio({ root }); studios.push(s); const c = await cookieOf(s);
  const o = await call(s, "GET", "/api/testing", { cookie: c });
  assert.equal(o.status, 200);
  assert.equal(o.body.enabled, false);
  assert.deepEqual(o.body.projects.map((p: { name: string; kind: string; psoTesting: boolean }) => [p.name, p.kind, p.psoTesting]), [["gateway", "orchestrator", "declared"]], "a new orchestrator declares PSO Testing; its dependencies are not installed yet");
  assert.deepEqual(o.body.history, []);
  const r = await post(s, c, "/api/testing/start", {});
  assert.equal(r.status, 403); assert.match(r.body.hint, /--testing/);
  assert.equal((await post(s, c, "/api/testing/cancel", {})).status, 403);
});

test("source excerpts come only from files inside a project of the workspace, redacted", async () => {
  const root = await workspace();
  mkdirSync(join(root, "gateway", "tests"), { recursive: true });
  writeFileSync(join(root, "gateway", "tests", "x.test.ts"), ["line 1", "line 2", 'const header = "Authorization: Bearer abcdefghijklmnopqrstuv";', "line 4"].join("\n"));
  writeFileSync(join(root, "secret.txt"), "outside any project");
  const s = await startStudio({ root }); studios.push(s); const c = await cookieOf(s);
  const ok = await call(s, "GET", "/api/testing/source?project=gateway&file=tests/x.test.ts&line=3", { cookie: c });
  assert.equal(ok.body.line, 3); assert.equal(ok.body.from, 1);
  assert.equal(ok.body.lines[2], 'const header = "Authorization: Bearer [redacted]";');
  for (const q of ["project=gateway&file=../secret.txt", "project=gateway&file=..%2Fsecret.txt", `project=gateway&file=${encodeURIComponent(join(root, "secret.txt"))}`, "project=gateway&file=node_modules/x/index.js", "project=gateway&file=.env", "project=nope&file=tests/x.test.ts", "project=../gateway&file=tests/x.test.ts"]) {
    const r = await call(s, "GET", `/api/testing/source?${q}&line=1`, { cookie: c });
    assert.ok(r.body.error && !r.body.lines, q);
  }
  assert.equal((await call(s, "GET", "/api/testing/run?id=../../etc/passwd", { cookie: c })).body.error, "unknown run");
});

test("with --testing: guards apply, the arguments are a fixed grammar, and a run is the real pso test whose report enters the history", { timeout: 300_000 }, async () => {
  const root = await workspace();
  const s = await startStudio({ root, testing: true }); studios.push(s); const c = await cookieOf(s);
  assert.equal((await call(s, "POST", "/api/testing/start", { cookie: c, body: {}, headers: { origin: "http://evil.example", "x-pso-studio": "1" } })).status, 403, "cross-origin");
  assert.equal((await call(s, "POST", "/api/testing/start", { cookie: c, body: {}, headers: { origin: `http://127.0.0.1:${s.port}` } })).status, 403, "the custom header is required");
  for (const body of [{ project: "../x" }, { project: "nope" }, { types: ["unit", "smoke"] }, { types: [] }, { filter: "x; rm -rf /" }, { filter: "$(whoami)" }]) assert.equal((await post(s, c, "/api/testing/start", body)).status, 400, JSON.stringify(body));
  // the orchestrator's dependencies are not installed: the run is real, ends quickly, and says so with a structured diagnostic
  const started = await post(s, c, "/api/testing/start", { project: "gateway", types: ["unit"] });
  assert.equal(started.status, 202); assert.equal(started.body.command, "pso test --orchestrator gateway --type unit");
  assert.equal((await post(s, c, "/api/testing/start", {})).status, 409, "one run at a time");
  let live: any;
  for (let i = 0; i < 240; i++) { live = (await call(s, "GET", "/api/testing/live?since=0", { cookie: c })).body.live; if (live?.finished) break; await new Promise((r) => setTimeout(r, 500)); }
  assert.ok(live?.finished, "the run finished");
  assert.match(live.id, /^\d{14}-[0-9a-f]{8}$/);
  assert.notEqual(live.status, "passed");
  assert.equal(live.projects[0].project, "gateway");
  const run = (await call(s, "GET", `/api/testing/run?id=${live.id}`, { cookie: c })).body;
  assert.equal(run.schema, "pso.test-report/1");
  assert.equal(run.projects[0].errors[0].code, "PSO_TEST_DEPENDENCY_MISSING");
  const o = (await call(s, "GET", "/api/testing", { cookie: c })).body;
  assert.equal(o.history[0].id, live.id, "the CLI's history and Studio's are the same");
  assert.equal((await post(s, c, "/api/testing/cancel", {})).status, 409, "nothing to cancel");
});
