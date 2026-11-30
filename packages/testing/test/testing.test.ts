// @pso/testing tested with real failures: what a failing PSO assertion carries, how pending is reported, what is redacted, and that the
// test-only utilities refuse a production process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createVerify } from "node:crypto";
import { assertContains, assertEquals, assertMatches, assertRejects, assertThrows, PsoAssertionError } from "../src/assert.ts";
import { decodePsoDiff, diffValues, encodePsoDiff, redact, stripPsoDiff } from "../src/diff.ts";
import { fakeUpstreams } from "../src/http.ts";
import { TestIssuer, TestSecurityError } from "../src/security.ts";
import { fixedClock, sequence, withEnv } from "../src/fixtures.ts";

const caught = (fn: () => unknown): PsoAssertionError => { try { fn(); } catch (e) { return e as PsoAssertionError; } throw new Error("no failure"); };

test("a structure failure lists every differing path with its kind, and node:assert still sees expected and actual", () => {
  const e = caught(() => assertEquals({ status: "INACTIVE", stock: 80, tags: ["a"] }, { status: "ACTIVE", stock: 100, tags: ["a", "b"] }));
  assert.ok(e instanceof assert.AssertionError, "a node:assert AssertionError: every runner and IDE understands it");
  const payload = decodePsoDiff(e.message);
  assert.deepEqual(payload?.differences?.map((d) => [d.path, d.kind, d.expected, d.actual]), [["$.status", "changed", '"ACTIVE"', '"INACTIVE"'], ["$.stock", "changed", "100", "80"], ["$.tags[1]", "missing", '"b"', undefined]]);
  assert.doesNotMatch(stripPsoDiff(e.message), /PSO-DIFF/);
});

test("a type change is not a value change, and a sensitive value is never shown", () => {
  const d = diffValues({ price: "10.00", password: "s3cret-A" }, { price: 10, password: "s3cret-B" });
  assert.deepEqual(d.map((x) => x.kind).sort(), ["changed", "type"]);
  assert.doesNotMatch(JSON.stringify(d), /s3cret/);
});

test("redaction: bearer and basic credentials, JWTs, key=value secrets, URL credentials and private keys", () => {
  assert.equal(redact("Authorization: Bearer abcdefghijklmnop"), "Authorization: Bearer [redacted]");
  assert.equal(redact("authorization=Basic dXNlcjpwYXNz"), "authorization=Basic [redacted]");
  for (const s of ["eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJhIn0.c2lnbmF0dXJlLXNpZ25hdHVyZQ", "password=hunter2", "postgres://app:hunter2@db/x", "-----BEGIN PRIVATE KEY-----\nMIIEvQ\n-----END PRIVATE KEY-----"]) assert.doesNotMatch(redact(s), /hunter2|MIIEvQ|c2lnbmF0dXJl/, s);
});

test("the transport marker survives a message round trip and is bounded", () => {
  const m = encodePsoDiff({ v: 1, message: "x", expected: "1", actual: "2" });
  assert.equal(decodePsoDiff(`boom ${m} more`)?.actual, "2");
  assert.equal(decodePsoDiff("no marker here"), undefined);
});

test("partial matches, contains, throws and rejects fail with the PSO error", async () => {
  assertMatches({ id: 1, name: "Desk", extra: true }, { name: "Desk" });
  assert.ok(caught(() => assertMatches({ id: 1, name: "Chair" }, { name: "Desk" })) instanceof PsoAssertionError);
  assertContains(["a", "b"], "b");
  assert.ok(caught(() => assertContains("abc", "z")) instanceof PsoAssertionError);
  assertThrows(() => { throw new TypeError("bad"); }, TypeError);
  assert.ok(caught(() => assertThrows(() => 1)) instanceof PsoAssertionError);
  await assertRejects(Promise.reject(new RangeError("x")), RangeError);
});

test("an upstream double answers only what was declared and records the calls", async () => {
  const up = fakeUpstreams().on("catalog", "GET", "/products/p-1").reply(200, { id: "p-1" });
  const client = up.asClient();
  assert.deepEqual(await client.get("catalog", "/products/p-1"), { id: "p-1" }, "get() resolves to the data, like the real UpstreamClient");
  up.assertCalled("catalog", "GET", "/products/p-1");
  await assert.rejects(client.get("catalog", "/products/p-2"), /unexpected upstream call/);
});

test("the test issuer signs ES256 tokens and refuses a production process", (t) => {
  const issuer = new TestIssuer();
  const token = issuer.token({ sub: "ana", scopes: ["orders:read"] });
  const [h, p, s] = token.split(".");
  const claims = JSON.parse(Buffer.from(p!, "base64url").toString()) as Record<string, unknown>;
  assert.equal(claims["sub"], "ana"); assert.equal(claims["iss"], issuer.issuer); assert.equal(claims["scope"], "orders:read");
  assert.ok(createVerify("SHA256").update(`${h}.${p}`).verify({ key: issuer.publicJwk as never, format: "jwk", dsaEncoding: "ieee-p1363" }, Buffer.from(s!, "base64url")));
  withEnv(t, { PSO_ENV: "production" });
  assert.throws(() => new TestIssuer(), TestSecurityError);
});

test("fixtures: a fixed clock and deterministic sequences", (t) => {
  const clock = fixedClock(t, "2026-01-01T00:00:00.000Z");
  assert.equal(new Date().toISOString(), "2026-01-01T00:00:00.000Z");
  clock.tick(1000);
  assert.equal(new Date().toISOString(), "2026-01-01T00:00:01.000Z");
  const id = sequence("p");
  assert.deepEqual([id(), id()], ["p-1", "p-2"]);
});
