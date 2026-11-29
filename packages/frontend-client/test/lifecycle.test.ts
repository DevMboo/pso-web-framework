import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkRemoteCompatibility, validateRelationships, type FrontendRuntimeConfig, type MeiModuleExport, type MeiMountProps, type RemoteManifest } from "@pso/frontend";
import { generateProject } from "@pso/frontend/node";
import { createMeiOutlet, mountMei, MeiMountError, appLocation, parseAppPath, sameLocation } from "../src/mei-host.ts";
import { createRemoteLoader, RemoteLoadError, type FederationRuntime } from "../src/remote.ts";

// a minimal element: the host side only ever empties it and appends the MEI's container
const element = () => { const e = { children: [] as unknown[], cleared: 0, dataset: {} as Record<string, string>, className: "", replaceChildren() { this.children = []; this.cleared++; }, appendChild(c: unknown) { this.children.push(c); return c; }, remove() { /* detached */ } }; return e; };
(globalThis as { document?: unknown }).document = { createElement: () => element() };

const props = (o: Partial<MeiMountProps> = {}): MeiMountProps => ({ context: {} as never, mountPath: "/a", basePath: "/", location: { pathname: "/a", search: "", hash: "" }, navigate: () => undefined, reportError: () => undefined, ...o });
const lifecycleModule = (log: string[], o: { failMount?: boolean } = {}): MeiModuleExport => ({
  kind: "pso-mei-module", name: "mei-a", contract: "1.1", framework: "vue",
  mount(el, p) { if (o.failMount) throw new Error("boom"); log.push(`mount ${p.location.pathname}`); return { update: (q) => { log.push(`update ${q.location.pathname}`); }, unmount: () => { log.push("unmount"); } }; },
});

test("mountMei: refuses a React-only module, empties the element when mount fails, guards update/unmount", async () => {
  const el = element();
  await assert.rejects(mountMei({ kind: "pso-mei-module", name: "mei-r", contract: "1.0", Root: () => null }, el as never, props()), (e: unknown) => e instanceof MeiMountError && /exports only a React component/.test((e as Error).message));
  await assert.rejects(mountMei(lifecycleModule([], { failMount: true }), el as never, props()), /failed to start: boom/);
  assert.ok(el.cleared >= 1, "a failed mount leaves nothing behind");
  const log: string[] = [];
  const h = await mountMei(lifecycleModule(log), el as never, props());
  h.update(props({ location: { pathname: "/a/1", search: "", hash: "" } }));
  await h.unmount(); await h.unmount();
  h.update(props({ location: { pathname: "/a/2", search: "", hash: "" } }));
  assert.deepEqual(log, ["mount /a", "update /a/1", "unmount"], "update after unmount is ignored and unmount runs once");
  const errors: Error[] = [];
  const bad = await mountMei({ ...lifecycleModule([]), mount: () => ({ update: () => { throw new Error("update failed"); }, unmount: () => undefined }) }, el as never, props({ reportError: (e) => errors.push(e) }));
  bad.update(props());
  assert.equal(errors[0]?.message, "update failed", "an exception in update is reported, not thrown into the shell");
});

const devConfig = (): FrontendRuntimeConfig => ({ schema: 1, fei: "fei-app", mode: "development", orchestrator: { basePath: "/api" }, remotes: { "mei-a": { devEntry: "http://localhost:9000/remoteEntry.js" }, "mei-r": { devEntry: "http://localhost:9001/remoteEntry.js" } } });
const fed = (mods: Record<string, unknown>): FederationRuntime => ({ registerRemotes: () => undefined, loadRemote: (async (id: string) => ({ default: mods[id.split("/")[0]!.replace(/_/g, "-")] })) as never });

test("loader: a non-React shell accepts lifecycle modules and refuses React-only (contract 1.0) modules before rendering", async () => {
  const reactOnly = { kind: "pso-mei-module", name: "mei-r", contract: "1.0", Root: () => null };
  const mods = { "mei-a": lifecycleModule([]), "mei-r": reactOnly };
  const ng = createRemoteLoader({ config: devConfig(), origin: "http://localhost:4200", federation: fed(mods), hostFramework: "angular", retries: 0 });
  assert.equal((await ng.load("mei-a")).framework, "vue");
  const e = await ng.load("mei-r").then(() => undefined, (x: RemoteLoadError) => x);
  assert.ok(e instanceof RemoteLoadError && e.kind === "incompatible" && /angular shell needs a module with the mount lifecycle/.test(e.message), String(e));
  const react = createRemoteLoader({ config: devConfig(), origin: "http://localhost:4200", federation: fed(mods), retries: 0 });
  assert.equal((await react.load("mei-r")).name, "mei-r", "a React shell still renders a 0.2 React module");
});

test("manifest compatibility: a contract 1.0 release is React-only", () => {
  const m = { schema: 1, kind: "pso-mei-manifest", name: "mei-a", host: "fei-app", version: "1.0.0", contract: { context: "1.0" }, entry: "remoteEntry.js", expose: "./module", shared: {}, scopes: [], routes: [], files: [], createdAt: "" } as RemoteManifest;
  assert.deepEqual(checkRemoteCompatibility(m, { name: "mei-a", host: "fei-app" }, { contract: "1.1", shared: {}, framework: "react" }), []);
  assert.match(checkRemoteCompatibility(m, { name: "mei-a", host: "fei-app" }, { contract: "1.1", shared: {}, framework: "vue" }).join(), /a vue shell needs contract 1.1/);
  assert.deepEqual(checkRemoteCompatibility({ ...m, contract: { context: "1.1" }, framework: "angular" }, { name: "mei-a", host: "fei-app" }, { contract: "1.1", shared: {}, framework: "vue" }), []);
});

test("relationships: cross-framework MEIs are reported, contract 1.0 MEIs are refused by non-React shells", () => {
  const fei = { file: "FEI.pso.ts", definition: { name: "fei-app", framework: "vue" as const, orchestrator: { service: "gateway" }, microfrontends: [{ name: "mei-a", path: "/a" }, { name: "mei-b", path: "/b" }] } };
  const mei = (name: string, extra: object) => ({ name, file: `${name}/MEI.pso.ts`, definition: { name, host: "fei-app", orchestrator: { service: "gateway" }, ...extra } });
  const d = validateRelationships(fei, [mei("mei-a", { framework: "angular" }), mei("mei-b", { contract: { context: "1.0" } })]);
  assert.ok(d.some((x) => x.code === "PSO_MEI_CROSS_FRAMEWORK" && x.severity === "info" && /an Angular microfrontend in the vue shell/.test(x.message)));
  assert.ok(d.some((x) => x.code === "PSO_MEI_CONTRACT_LIFECYCLE" && x.severity === "error" && /mei-b/.test(x.message)));
});

test("outlet: load, mount, forward updates, isolate a failure, retry with a forced reload, clean up", async () => {
  const log: string[] = [];
  let loads = 0; const forced: boolean[] = [];
  let report: ((e: Error) => void) | undefined;
  const capture = (m: MeiModuleExport): MeiModuleExport => ({ ...m, mount: (el, p) => { report = p.reportError; return m.mount!(el, p); } });
  const loader = { load: async (_n: string, o: { force?: boolean } = {}) => { loads++; forced.push(!!o.force); return capture(lifecycleModule(log)); } } as never;
  const states: string[] = [];
  let loc = { pathname: "/a", search: "", hash: "" };
  const host = element();
  const o = createMeiOutlet({ name: "mei-a", loader, element: host as never, props: () => ({ context: {} as never, mountPath: "/a", basePath: "/", location: loc, navigate: () => undefined }), onState: (s) => states.push(s.state) });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(states, ["loading", "mounted"]);
  loc = { pathname: "/a/7", search: "?x=1", hash: "" };
  o.refresh();
  assert.deepEqual(log, ["mount /a", "update /a/7"]);
  report!(new Error("render failed"));
  assert.equal(states.at(-1), "failed", "an error the MEI reports replaces it with the error page");
  assert.equal(log.at(-1), "unmount", "the failed MEI is unmounted");
  o.retry();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(forced, [false, true], "retry forces a fresh load");
  assert.equal(states.at(-1), "mounted");
  await o.destroy();
  assert.equal(log.filter((x) => x === "unmount").length, 2);
  assert.equal(loads, 2);
});

test("locations: application paths without the base path; equality", () => {
  assert.deepEqual(appLocation("/commerce/", { pathname: "/commerce/a/1", search: "?q=1", hash: "#h" }), { pathname: "/a/1", search: "?q=1", hash: "#h" });
  assert.deepEqual(appLocation("/", { pathname: "/", search: "", hash: "" }), { pathname: "/", search: "", hash: "" });
  assert.deepEqual(parseAppPath("/a/1?x=2#y"), { pathname: "/a/1", search: "?x=2", hash: "#y" });
  assert.ok(sameLocation(parseAppPath("/a"), parseAppPath("/a")) && !sameLocation(parseAppPath("/a"), parseAppPath("/a?x")));
});

test("codegen: Angular and Vue MEIs get their binding's route types, the right page specifiers and their entry wrappers", () => {
  for (const fw of ["angular", "vue"] as const) {
    const dir = mkdtempSync(join(tmpdir(), `pso-${fw}-`));
    const page = fw === "angular" ? "./src/pages/home.page.ts" : "./src/pages/HomePage.vue";
    writeFileSync(join(dir, "MEI.pso.ts"), `import { defineMEI } from "@pso/frontend";\nexport default defineMEI({ name: "mei-x", framework: "${fw}", host: "fei-app", orchestrator: { service: "gateway" } });\n`);
    writeFileSync(join(dir, "ROUTES.pso.ts"), `import { defineFrontendRoutes } from "@pso/frontend";\nexport default defineFrontendRoutes({ routes: [{ path: "/", page: "${page}", title: "X" }, { path: "/:id", page: "${page}" }] });\n`);
    generateProject(dir);
    const g = readFileSync(join(dir, ".pso", "generated", "mei.ts"), "utf8");
    assert.match(g, new RegExp(`from "@pso/frontend-${fw}"`));
    assert.match(g, /export const framework = "/);
    if (fw === "angular") {
      assert.match(g, /import\("\.\.\/\.\.\/src\/pages\/home\.page"\)/, "ngc output is imported without the .ts extension");
      assert.ok(existsSync(join(dir, ".pso", "generated", "angular-expose.js")) && existsSync(join(dir, ".pso", "generated", "angular-standalone.js")));
      assert.match(readFileSync(join(dir, ".pso", "generated", "angular-expose.js"), "utf8"), /export \{ default \} from "\.\.\/ngc\/src\/module\.js"/);
    } else {
      assert.match(g, /import\("\.\.\/\.\.\/src\/pages\/HomePage\.vue"\)/);
      assert.match(readFileSync(join(dir, ".pso", "generated", "standalone.ts"), "utf8"), /@pso\/frontend-vue\/dev/);
    }
  }
});
