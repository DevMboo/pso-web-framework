import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentServer } from "../src/agent/server.ts";
import { AuditLog, DirLock, P } from "../src/agent/state.ts";

/**
 * Locks shared by concurrent agent processes (one per SSH connection). A lock directory exists for a moment before its owner.json:
 * another process must treat it as being taken, never as abandoned. Seen for real as an "internal error" in the handshake when several
 * connections overlapped: one process deleted the lock another was creating, whose rename then failed with ENOENT.
 */
const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const home = () => { const d = mkdtempSync(join(tmpdir(), "pso-agent-lock-")); dirs.push(d); return d; };

test("a lock directory without an owner yet is being taken: it is held, not stolen and not released by someone else", () => {
  const dir = join(home(), "locks", "audit"); mkdirSync(dir, { recursive: true });
  const lock = new DirLock(dir);
  assert.equal(lock.status(), "held");
  assert.equal(lock.tryAcquire({ id: "other", purpose: "test", pid: process.pid }), false);
  lock.release("other");
  assert.ok(existsSync(dir), "release by another process leaves a lock that is being created");
});

test("a lock directory that stayed ownerless past the grace period is stale, and can be cleaned", () => {
  const dir = join(home(), "locks", "audit"); mkdirSync(dir, { recursive: true });
  const old = (Date.now() - DirLock.OWNERLESS_GRACE_MS - 5_000) / 1000;
  utimesSync(dir, old, old);
  const lock = new DirLock(dir);
  assert.equal(lock.status(), "stale");
  lock.release("anyone");
  assert.equal(existsSync(dir), false);
});

test("concurrent agent processes append to one audit log: nothing throws and the hash chain stays intact", { timeout: 120_000 }, async () => {
  const h = home(); mkdirSync(P.state(h), { recursive: true });
  const N = 6, EACH = 40;
  const script = `import { AuditLog } from ${JSON.stringify(new URL("../src/agent/state.ts", import.meta.url).href)};
const log = new AuditLog(process.argv[1]);
for (let i = 0; i < ${EACH}; i++) log.append("test.concurrent", "info", { name: "p" + process.pid }, {}, { i });`;
  const runs = Array.from({ length: N }, () => new Promise<{ code: number | null; err: string }>((res) => {
    const c = spawn(process.execPath, ["--input-type=module", "-e", script, h], { stdio: ["ignore", "ignore", "pipe"] });
    let err = ""; c.stderr.on("data", (b) => { err += b; }); c.on("close", (code) => res({ code, err }));
  }));
  const results = await Promise.all(runs);
  for (const r of results) assert.equal(r.code, 0, `an appending process failed: ${r.err.slice(0, 500)}`);
  const v = new AuditLog(h).verify();
  assert.equal(v.ok, true, `the audit chain broke at entry ${v.brokenAt}`);
  assert.equal(v.entries, N * EACH, "every entry of every process is in the log");
});

test("an internal error is written to the audit log, as the answer to the client says", async () => {
  const h = home();
  const server = new AgentServer(h, () => ({ pid: undefined }), "test-src");
  (server.auth as unknown as { hello: () => never }).hello = () => { throw Object.assign(new Error("disk went away"), { code: "EIO" }); };
  const r = await server.handle({ v: 1, id: 7, op: "hello", args: { versions: [1], challenge: "c".repeat(24) } }) as { ok: boolean; error: { code: string; message: string } };
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "INTERNAL");
  assert.match(r.error.message, /details are in the agent's audit log/);
  const e = server.audit.read(10, { event: "agent.internal_error" });
  assert.equal(e.length, 1);
  assert.deepEqual(e[0]!.data, { op: "hello", error: "Error: disk went away", code: "EIO" });
});
