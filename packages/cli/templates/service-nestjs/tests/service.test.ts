import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createTestService, type TestService } from "@pso/nestjs/testing";
import { modules } from "../src/modules";

// The real service (configuration, access rules, problems, routes) on a local port, without a database.
let service: TestService;
before(async () => { service = await createTestService({ modules, env: { PSO_SERVICE_NAME: "{{name}}", PSO_SERVICE_PREFIX: "{{prefix}}" } }); });
after(async () => { await service?.close(); });

test("the service is alive and ready", async () => {
  assert.equal((await service.request("GET", "/health/live")).status, 200);
  assert.equal((await service.request("GET", "/health/ready")).status, 200);
});

test("nothing is open: a path without a token is refused with a problem", async () => {
  const r = await service.request("GET", "{{prefix}}/anything");
  assert.equal(r.status, 401);
  assert.match(r.headers.get("content-type") ?? "", /^application\/problem\+json/);
});
