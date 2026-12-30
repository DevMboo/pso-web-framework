import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { assertProblem } from "@pso/testing/http";
import { createTestOrchestrator, type TestOrchestrator } from "@pso/fastify/testing";
import { TestIssuer } from "@pso/testing/security";

// The real orchestrator (its modules, routes, guards and rules), compiled and started on a local port for this file. Its tokens come from
// a test identity provider. A test replaces what it does not want to reach: createTestOrchestrator({ replace: [[UpstreamClient, fake]] }).
const issuer = new TestIssuer();
let app: TestOrchestrator | undefined;
before(async () => { await issuer.serve(); app = await createTestOrchestrator({ env: { ...process.env, ...issuer.env() } }); });
after(async () => { await app?.close(); await issuer.close(); });

test("the orchestrator is alive and ready", async () => {
  assert.equal((await app!.request("GET", "/health/live")).status, 200);
  assert.equal((await app!.request("GET", "/health/ready")).status, 200);
});

test("a path that no ROUTES.pso.ts declares does not exist", async () => {
  await assertProblem(await app!.request("GET", "/not-declared"), { status: 404, code: "PSO_HTTP_NOT_FOUND" });
});
