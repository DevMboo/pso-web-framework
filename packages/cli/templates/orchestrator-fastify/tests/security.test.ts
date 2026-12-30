import { after, before, test } from "node:test";
import { assertContains, assertMatches } from "@pso/testing";
import { createTestSecurity } from "@pso/testing/http";

// PSO Testing: this orchestrator's REAL security configuration (pso.config.json and the PSO_JWT_* layers) and verification rules,
// trusting only a test identity provider started on 127.0.0.1 for this file. No identity provider, no running orchestrator.
let security: Awaited<ReturnType<typeof createTestSecurity>>;
let started: typeof security | undefined; // `before` does not run when a name filter selects no test of this file
before(async () => { security = started = await createTestSecurity(); });
after(async () => { await started?.close(); });

test("a token of the trusted identity provider is accepted with its subject and scopes", async () => {
  const result = await security.authenticate(security.issuer.bearer({ sub: "ana", scopes: ["products:read"] }));
  assertMatches(result, { ok: true });
  const principal = (result as unknown as { principal: { subject: string; scopes: readonly string[] } }).principal;
  assertMatches(principal, { subject: "ana" });
  assertContains(principal.scopes, "products:read");
});

test("an expired token is refused", async () => {
  assertMatches(await security.authenticate(security.issuer.bearer({ sub: "ana", expiresInSeconds: -600 })), { ok: false, reason: "expired" });
});

test("a token signed by a key the identity provider never published is refused", async () => {
  const result = await security.authenticate(`Bearer ${security.issuer.invalidToken("unknown-key")}`);
  assertMatches(result, { ok: false });
  assertContains(["unknown_key", "bad_signature"], (result as { reason: string }).reason);
});

test("an unsigned token (alg none) and a request without credentials are refused", async () => {
  assertMatches(await security.authenticate(`Bearer ${security.issuer.invalidToken("unsigned")}`), { ok: false, reason: "bad_algorithm" });
  assertMatches(await security.authenticate(undefined), { ok: false, reason: "missing_header" });
});
