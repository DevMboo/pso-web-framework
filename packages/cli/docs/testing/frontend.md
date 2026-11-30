---
title: Testing FEIs and MEIs
description: How the frontends of a PSO workspace are tested without a browser or a running orchestrator - the PSO context, the fake backend, the MEI lifecycle harness, the FEI shell runtime, and component testing with Testing Library (React), TestBed (Angular) and Vue Test Utils.
order: 5
status: implemented
keywords: [fei, mei, react testing library, angular testbed, vue test utils, jsdom, FakeBackend, mountMeiForTest, createTestFeiRuntime, node:test]
related: [testing/overview, testing/libraries, frontend/overview, frontend/lifecycle-contract]
---
FEIs (application shells) and MEIs (microfrontends) are tested with `node:test` in a jsdom document, with the framework's own testing library, and with harnesses from `@pso/testing/frontend` that use the real PSO runtime instead of re-implementing it. There is no Vite, no Axios and no browser: a test file is plain TypeScript.

## How a frontend test runs

`pso test --mei <name>` (or `npm test` in the project) runs:

```bash
node --import @pso/testing/register --test --test-force-exit "test/**/*.test.ts"
```

`@pso/testing/register` compiles the test and the code it imports with the project's own TypeScript and `tsconfig.json`, `.vue` files with the project's own `vue/compiler-sfc`, inlines Angular `templateUrl` and `styleUrl`, and replaces style and asset imports with empty modules. `import "@pso/testing/dom"` at the top of a file installs the jsdom document.

## The harnesses

| Helper | What it is | Use it to |
|---|---|---|
| `FakeBackend` | a `fetch` that answers declared routes with JSON or an RFC 9457 problem, and records every request | arrange what the orchestrator answers, assert what was called |
| `createTestContext(o)` | the real PSO context (`buildContext`) with a user, scopes, tenant, the API client on the fake backend, notifications and navigation | give a component what a FEI gives it |
| `mountMeiForTest(module, o)` | mounts a MEI the way every shell does, through its lifecycle contract (`mount`, `update`, `unmount`) | test a MEI as a whole, whatever its framework |
| `createTestFeiRuntime(o)` | the real FEI runtime (`createFeiRuntime`) with the development token mode, an in-memory federation and your middlewares | test redirects, guards and the shell's routing |
| `renderWithPso` (`/react`), `mountWithPso` (`/vue`), `createWithPso` (`/angular`) | the framework's own renderer with the PSO context provided | test one component |
| `waitFor`, `textOf` | waits for an asynchronous condition; reads text the way a person sees it | assert after data loads |

`mountWithPso` takes `route: "/items/a-1"` (and `routePattern: "/items/:id"`) to mount a component inside an in-memory router, for components that read route parameters; `await ready` waits for the first navigation. React components use `MemoryRouter` from react-router; Angular components receive `provideRouter([])`.

## Example: a MEI page

The test every new MEI starts with. It goes through the lifecycle contract every MEI implements, so its body is the same in the three frameworks; only the module file and, for Angular, the just-in-time compiler import differ.

```typescript tech="react" title="test/catalog.page.test.ts"
import "@pso/testing/dom";
import { test } from "node:test";
import { assertContains, assertEquals } from "@pso/testing";
import { FakeBackend, mountMeiForTest, textOf, waitFor } from "@pso/testing/frontend";
import mod from "../src/module.tsx";

test("the home page lists the catalog the orchestrator returns", async () => {
  // Arrange: what the orchestrator answers
  const backend = new FakeBackend().on("GET", "/api/catalog", 200, [{ id: "a-1", name: "First item" }]);
  // Act: mount the microfrontend the way a shell does
  const mei = await mountMeiForTest(mod, { mountPath: "/catalog", path: "/catalog", backend });
  try {
    // Assert: what a person sees, and what was requested
    const names = await waitFor(() => { const li = [...mei.element.querySelectorAll("li")].map(textOf); return li.length === 1 && li; });
    assertEquals(names, ["First item"]);
    backend.assertRequested("GET", "/api/catalog");
  } finally { await mei.unmount(); }
});

test("a 403 problem from the orchestrator is shown as not allowed", async () => {
  const backend = new FakeBackend().problem("GET", "/api/catalog", 403, { title: "Forbidden", code: "PSO_FORBIDDEN" });
  const mei = await mountMeiForTest(mod, { mountPath: "/catalog", path: "/catalog", backend });
  try {
    assertContains(textOf(await waitFor(() => mei.element.querySelector('[role="alert"]'))), "You are not allowed to see this.");
  } finally { await mei.unmount(); }
});
```

```typescript tech="angular" title="test/catalog.page.test.ts"
import "@pso/testing/dom";
import "@angular/compiler";
import { test } from "node:test";
import { assertContains, assertEquals } from "@pso/testing";
import { FakeBackend, mountMeiForTest, textOf, waitFor } from "@pso/testing/frontend";
import mod from "../src/module.ts";

test("the home page lists the catalog the orchestrator returns", async () => {
  // Arrange: what the orchestrator answers
  const backend = new FakeBackend().on("GET", "/api/catalog", 200, [{ id: "a-1", name: "First item" }]);
  // Act: mount the microfrontend the way a shell does
  const mei = await mountMeiForTest(mod, { mountPath: "/catalog", path: "/catalog", backend });
  try {
    // Assert: what a person sees, and what was requested
    const names = await waitFor(() => { const li = [...mei.element.querySelectorAll("li")].map(textOf); return li.length === 1 && li; });
    assertEquals(names, ["First item"]);
    backend.assertRequested("GET", "/api/catalog");
  } finally { await mei.unmount(); }
});

test("a 403 problem from the orchestrator is shown as not allowed", async () => {
  const backend = new FakeBackend().problem("GET", "/api/catalog", 403, { title: "Forbidden", code: "PSO_FORBIDDEN" });
  const mei = await mountMeiForTest(mod, { mountPath: "/catalog", path: "/catalog", backend });
  try {
    assertContains(textOf(await waitFor(() => mei.element.querySelector('[role="alert"]'))), "You are not allowed to see this.");
  } finally { await mei.unmount(); }
});
```

```typescript tech="vue" title="test/catalog.page.test.ts"
import "@pso/testing/dom";
import { test } from "node:test";
import { assertContains, assertEquals } from "@pso/testing";
import { FakeBackend, mountMeiForTest, textOf, waitFor } from "@pso/testing/frontend";
import mod from "../src/module.ts";

test("the home page lists the catalog the orchestrator returns", async () => {
  // Arrange: what the orchestrator answers
  const backend = new FakeBackend().on("GET", "/api/catalog", 200, [{ id: "a-1", name: "First item" }]);
  // Act: mount the microfrontend the way a shell does
  const mei = await mountMeiForTest(mod, { mountPath: "/catalog", path: "/catalog", backend });
  try {
    // Assert: what a person sees, and what was requested
    const names = await waitFor(() => { const li = [...mei.element.querySelectorAll("li")].map(textOf); return li.length === 1 && li; });
    assertEquals(names, ["First item"]);
    backend.assertRequested("GET", "/api/catalog");
  } finally { await mei.unmount(); }
});

test("a 403 problem from the orchestrator is shown as not allowed", async () => {
  const backend = new FakeBackend().problem("GET", "/api/catalog", 403, { title: "Forbidden", code: "PSO_FORBIDDEN" });
  const mei = await mountMeiForTest(mod, { mountPath: "/catalog", path: "/catalog", backend });
  try {
    assertContains(textOf(await waitFor(() => mei.element.querySelector('[role="alert"]'))), "You are not allowed to see this.");
  } finally { await mei.unmount(); }
});
```

## Example: one component

To test one page or component, mount it with the framework's own renderer and the PSO context (user, scopes, the API on a `FakeBackend`). `pso make:test <component> --mei <name>` writes this skeleton for you.

```typescript tech="react" title="test/home.test.ts"
import "@pso/testing/dom";
import { test } from "node:test";
import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { assertEquals } from "@pso/testing";
import { FakeBackend, textOf, waitFor } from "@pso/testing/frontend";
import { renderWithPso } from "@pso/testing/react";
import Home from "../src/pages/Home";

test("Home lists the catalog for a signed-in user", async () => {
  const backend = new FakeBackend().on("GET", "/api/catalog", 200, [{ id: "a-1", name: "First item" }]);
  // Testing Library's render(), inside a router, with the PSO context
  const view = renderWithPso(createElement(MemoryRouter, null, createElement(Home)), { user: { id: "ana" }, scopes: ["catalog:read"], backend });
  const names = await waitFor(() => { const li = [...view.container.querySelectorAll("li")].map(textOf); return li.length === 1 && li; });
  assertEquals(names, ["First item"]);
  view.unmount();
});
```

```typescript tech="angular" title="test/home.page.test.ts"
import "@pso/testing/dom";
import "@angular/compiler";
import { test } from "node:test";
import { assertEquals } from "@pso/testing";
import { FakeBackend, textOf, waitFor } from "@pso/testing/frontend";
import { createWithPso } from "@pso/testing/angular";
import HomePage from "../src/pages/home.page";

test("HomePage lists the catalog for a signed-in user", async () => {
  const backend = new FakeBackend().on("GET", "/api/catalog", 200, [{ id: "a-1", name: "First item" }]);
  // TestBed with the PSO context and a router, the standalone component created and rendered once
  const { fixture } = await createWithPso(HomePage, { user: { id: "ana" }, scopes: ["catalog:read"], backend });
  const names = await waitFor(() => { fixture.detectChanges(); const li = [...fixture.nativeElement.querySelectorAll("li")].map(textOf); return li.length === 1 && li; });
  assertEquals(names, ["First item"]);
  fixture.destroy();
});
```

```typescript tech="vue" title="test/home-page.test.ts"
import "@pso/testing/dom";
import { test } from "node:test";
import { assertEquals } from "@pso/testing";
import { FakeBackend, textOf, waitFor } from "@pso/testing/frontend";
import { mountWithPso } from "@pso/testing/vue";
import HomePage from "../src/pages/HomePage.vue";

test("HomePage lists the catalog for a signed-in user", async () => {
  const backend = new FakeBackend().on("GET", "/api/catalog", 200, [{ id: "a-1", name: "First item" }]);
  // Vue Test Utils' mount(), inside an in-memory router, with PSO_CONTEXT provided
  const { wrapper, ready } = mountWithPso(HomePage, { user: { id: "ana" }, scopes: ["catalog:read"], backend, route: "/" });
  await ready;
  const names = await waitFor(() => { const li = [...wrapper.element.querySelectorAll("li")].map(textOf); return li.length === 1 && li; });
  assertEquals(names, ["First item"]);
  wrapper.unmount();
});
```

## Example: the shell

This is the test every new FEI starts with: the shell's real navigation pipeline (its `FEI.pso.ts`, `ROUTES.pso.ts` and middlewares) with a test identity. The framework is named for the runtime; the pipeline itself is the same.

```typescript tech="react" title="test/shell.test.ts"
import "@pso/testing/dom";
import { test } from "node:test";
import { assertMatches, assertSame } from "@pso/testing";
import { createTestFeiRuntime } from "@pso/testing/frontend";
import { customMiddlewares, fei, feiRoutes } from "../.pso/generated/fei";

const home = { pathname: "/", search: "", hash: "" };

test("a visitor without a session is sent to the sign-in page", async () => {
  const { runtime } = await createTestFeiRuntime({ fei, routes: feiRoutes, customMiddlewares, framework: "react", identity: null });
  const result = await runtime.check(home);
  assertMatches(result, { type: "redirect" });
  assertSame((result as { to: string }).to.startsWith(fei.security?.loginPath ?? "/login"), true, "the redirect goes to the sign-in page");
});

test("a signed-in user opens the shell's home page", async () => {
  const { runtime } = await createTestFeiRuntime({ fei, routes: feiRoutes, customMiddlewares, framework: "react", identity: { sub: "ana", scopes: [] } });
  assertMatches(await runtime.check(home), { type: "continue" });
});
```

```typescript tech="angular" title="test/shell.test.ts"
import "@pso/testing/dom";
import "@angular/compiler";
import { test } from "node:test";
import { assertMatches, assertSame } from "@pso/testing";
import { createTestFeiRuntime } from "@pso/testing/frontend";
import { customMiddlewares, fei, feiRoutes } from "../.pso/generated/fei";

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
```

```typescript tech="vue" title="test/shell.test.ts"
import "@pso/testing/dom";
import { test } from "node:test";
import { assertMatches, assertSame } from "@pso/testing";
import { createTestFeiRuntime } from "@pso/testing/frontend";
import { customMiddlewares, fei, feiRoutes } from "../.pso/generated/fei";

const home = { pathname: "/", search: "", hash: "" };

test("a visitor without a session is sent to the sign-in page", async () => {
  const { runtime } = await createTestFeiRuntime({ fei, routes: feiRoutes, customMiddlewares, framework: "vue", identity: null });
  const result = await runtime.check(home);
  assertMatches(result, { type: "redirect" });
  assertSame((result as { to: string }).to.startsWith(fei.security?.loginPath ?? "/login"), true, "the redirect goes to the sign-in page");
});

test("a signed-in user opens the shell's home page", async () => {
  const { runtime } = await createTestFeiRuntime({ fei, routes: feiRoutes, customMiddlewares, framework: "vue", identity: { sub: "ana", scopes: [] } });
  assertMatches(await runtime.check(home), { type: "continue" });
});
```

Microfrontends a shell test needs are passed as `remotes` (module objects): the module federation runtime is replaced by an in-memory one, so nothing is fetched.

## Limits and troubleshooting

- The tests run in jsdom, not a browser: layout, CSS and real network behaviour are not tested. Browser end-to-end tests against a deployed stack are outside `pso test`.
- `TypeError: Cannot read properties of undefined (reading 'params')` from a Vue component: it uses `useRoute()`; mount it with `route: "/"`.
- `has no "typescript" dependency` from `pso testing:install`: the harness compiles with the project's TypeScript; add it.
- Angular compiles components just in time in tests (`import "@angular/compiler"` is done by `@pso/testing/angular`); the production build stays AOT.
- A test that never ends usually waits on a timer of the application: `pso test` passes `--test-force-exit`, and the project's `npm test` script does too.
