// Node runs the partially compiled Angular packages without the linker: the JIT compiler finishes them (tests only; browsers get AOT output).
import "@angular/compiler";
import { test } from "node:test";
import assert from "node:assert/strict";
import { HostLocationStrategy, toAngularRoutes } from "../src/mei.ts";

test("host location strategy: Angular's router asks the host to navigate and follows the host's location", () => {
  const nav: Array<[string, boolean]> = [];
  const s = new HostLocationStrategy(() => ({ location: { pathname: "/c", search: "", hash: "" }, basePath: "/shop/", navigate: (to: string, o?: { replace?: boolean }) => { nav.push([to, !!o?.replace]); } }));
  const pops: unknown[] = [];
  s.onPopState((e) => pops.push(e));
  assert.equal(s.path(), "/c");
  s.replaceState(null, "", "/c", ""); // after the first navigation: not forwarded
  s.pushState(null, "", "/c/1", "tab=2");
  assert.deepEqual(nav, [["/c/1?tab=2", false]]);
  s.sync({ pathname: "/c/1", search: "?tab=2", hash: "" });
  assert.equal(pops.length, 0, "the change it asked for is not replayed");
  s.sync({ pathname: "/c", search: "", hash: "" });
  assert.equal(pops.length, 1);
  assert.equal(s.path(), "/c");
  assert.equal(s.prepareExternalUrl("/c/3"), "/shop/c/3");
  assert.equal(s.getBaseHref(), "", "application paths: the base path is applied to links only");
});

test("routes: a page the session lacks the scopes for matches a Denied sibling instead", () => {
  class Denied {}
  const r = toAngularRoutes([{ path: "/", title: "List" }, { path: "/:id", scopes: ["c:read"] }], { Denied: Denied as never });
  assert.deepEqual(r.map((x) => x.path), ["", ":id", ":id"]);
  assert.equal(r[0]!.pathMatch, "full");
  assert.equal(r[1]!.canMatch?.length, 1);
  assert.equal(r[2]!.component, Denied);
});
