import { test } from "node:test";
import assert from "node:assert/strict";
import { createHostHistory, toVueRoutes } from "../src/mei.ts";

test("host history: the router asks the host to navigate, and follows the host's location changes", () => {
  const nav: Array<[string, boolean]> = [];
  let loc = { pathname: "/c", search: "", hash: "" };
  const h = createHostHistory(() => ({ location: loc, basePath: "/shop/", navigate: (to: string, o?: { replace?: boolean }) => { nav.push([to, !!o?.replace]); } }));
  const heard: string[] = [];
  h.history.listen((to, from) => heard.push(`${from}->${to}`));
  assert.equal(h.history.location, "/c");
  h.history.replace("/c"); // the router's first navigation: not forwarded
  h.history.push("/c/1");
  assert.deepEqual(nav, [["/c/1", false]]);
  h.sync({ pathname: "/c/1", search: "", hash: "" }); // the host confirms the change this router asked for: no event
  assert.deepEqual(heard, []);
  h.sync({ pathname: "/c", search: "?p=2", hash: "" }); // browser back, or the shell navigated
  assert.deepEqual(heard, ["/c/1->/c?p=2"]);
  assert.equal(h.history.createHref("/c/9"), "/shop/c/9", "links carry the shell's base path");
  h.history.destroy(); h.sync({ pathname: "/x", search: "", hash: "" });
  assert.equal(heard.length, 1, "no listener after destroy");
  void loc; loc = { pathname: "/c", search: "", hash: "" };
});

test("routes: ROUTES.pso.ts paths become children of the mount path; scopes and titles travel in meta", () => {
  const r = toVueRoutes([{ path: "/", title: "List" }, { path: "/:id", scopes: ["c:read"] }, { path: "/old", redirect: "/c" }]);
  assert.deepEqual(r.map((x) => x.path), ["", ":id", "old"]);
  assert.deepEqual(r[1]!.meta, { scopes: ["c:read"] });
  assert.equal((r[2] as { redirect?: string }).redirect, "/c");
});
