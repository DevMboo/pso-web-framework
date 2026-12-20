import "@pso/testing/dom";
import "@angular/compiler";
import { test } from "node:test";
import { assertMatches, assertSame } from "@pso/testing";
import { createTestFeiRuntime } from "@pso/testing/frontend";
import { customMiddlewares, fei, feiRoutes } from "../.pso/generated/fei";

// PSO Testing: the shell's REAL navigation pipeline (FEI.pso.ts, ROUTES.pso.ts, its middlewares) with a test identity. No browser.
const home = { pathname: "/", search: "", hash: "" };

test("a visitor without a session is sent to the sign-in page", async () => {
  const { runtime } = await createTestFeiRuntime({ fei, routes: feiRoutes, customMiddlewares, framework: "angular", identity: null });
  const result = await runtime.check(home);
  assertMatches(result, { type: "redirect" });
  assertSame((result as { to: string }).to.startsWith(fei.security?.loginPath ?? "/login"), true, "the redirect goes to the sign-in page");
});

test("a signed-in user opens the shell's home page", async () => {
  const { runtime } = await createTestFeiRuntime({ fei, routes: feiRoutes, customMiddlewares, framework: "angular", identity: { sub: "ana", scopes: [] } });
  assertMatches(await runtime.check(home), { type: "continue" });
});
