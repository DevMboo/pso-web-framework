import "reflect-metadata";
import { join } from "node:path";
import { validateModules, type ActiveRoute, type Diagnostic, type ModelContext, type ModuleModel, type RouteDecl } from "@pso/core";
import { K, loadModules, readMeta, type ParamBinding } from "@pso/http";
import { refuse } from "./start-error.ts";

/** MODULE.pso.ts and ROUTES.pso.ts are the authority, exactly as in the PSO orchestrator: the same decorators, the same validator. */
export type Ctor = (new (...args: never[]) => unknown) & { name: string };
export type LoadedModule = ReturnType<typeof loadModules>[number];
/** the classes PSO gives to every module; `pso validate` reads the same list from the CLI */
export const BUILTINS = ["UpstreamClient", "Dispatch", "ChannelPublisher"] as const;

/** the probes are the framework's: declared here so that no module can take their name or their paths */
const probe = (action: string): RouteDecl => ({ method: "GET", path: `/health/${action}`, controller: "HealthController", action, public: true, guards: [] });
const HEALTH: ModuleModel = {
  dir: "health", hasModule: true, hasRoutes: true, name: "health", controllers: ["HealthController"], providers: [], exports: [], imports: [], routesFromOwnRegistry: true, providerModels: [], undeclaredControllers: [], shapeErrors: [],
  controllerModels: [{ name: "HealthController", decorated: true, prefix: "/health", deps: [], actions: [{ name: "live", method: "GET", path: "/live" }, { name: "ready", method: "GET", path: "/ready" }] }], routes: [probe("live"), probe("ready")],
};

export interface OrchestratorModel { modules: LoadedModule[]; routes: ActiveRoute[]; diagnostics: Diagnostic[]; ok: boolean }
export function loadModel(modulesRoot: string, label: string, routesFile: string, context: Omit<ModelContext, "builtins">): OrchestratorModel {
  const modules = loadModules(modulesRoot, { routesFile, label });
  const verdict = validateModules([HEALTH, ...modules.map((m) => m.model)], { ...context, builtins: new Set(BUILTINS) });
  return { modules, routes: verdict.routes.filter((x) => x.module !== HEALTH.dir), diagnostics: verdict.diagnostics, ok: verdict.ok };
}
export const modulesRootOf = (appDir: string, modulesDir: string): string => join(appDir, ...modulesDir.split("/"));

/** The class behind an active route, and what its action receives (the parameter decorators of @pso/http and @pso/security). */
export const controllerOf = (modules: readonly LoadedModule[], r: ActiveRoute): Ctor => ((modules.find((m) => m.model.dir === r.module)?.def?.controllers ?? []) as Ctor[]).find((c) => c.name === r.controller)!;
export const parametersOf = (c: Ctor, action: string): ParamBinding[] => readMeta<ParamBinding[]>(K.params, c.prototype as object, action) ?? [];

const literalFirst = (a: string, b: string): number => {
  const x = a.split("/"), y = b.split("/");
  for (let i = 0; i < Math.min(x.length, y.length); i++) { const p = x[i]!.startsWith(":"), q = y[i]!.startsWith(":"); if (p !== q) return p ? 1 : -1; }
  return 0;
};
/** Finds the declared route of a request: a fixed segment wins over a parameter in the same place. A path segment is one value: one that hides "/" or a control character matches nothing. */
export function routeMatcher(routes: readonly ActiveRoute[]): (method: string, path: string) => ActiveRoute | undefined {
  const compiled = routes.map((route, i) => ({ route, i })).sort((a, b) => literalFirst(a.route.path, b.route.path) || a.i - b.i)
    .map(({ route }) => ({ route, re: new RegExp(`^${route.path.split("/").map((s) => (s.startsWith(":") ? "([^/]+)" : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/")}$`) }));
  return (method, path) => compiled.find(({ route, re }) => {
    const m = route.method === method ? re.exec(path) : null;
    // eslint-disable-next-line no-control-regex
    try { return !!m && !m.slice(1).some((v) => /[/\\\u0000-\u001f\u007f]/.test(decodeURIComponent(v))); } catch { return false; }
  })?.route;
}

/** what a framework class carries so that a second copy of its package is recognised (@pso/http) */
const tokenOf = (c: unknown): string | undefined => (Object.getOwnPropertyDescriptor(c as object, Symbol.for("pso.di.token"))?.value as { id?: string } | undefined)?.id;
/**
 * One instance per class, made with the instances its constructor names. Which class may depend on which was decided by the validator.
 * `given` are instances that exist already: UpstreamClient and what a test replaces (a test imports a class from src/, the orchestrator
 * runs the compiled one: a class of the application is recognised by its name).
 */
export function container(given: ReadonlyArray<readonly [Ctor | string, unknown]>): <T>(c: Ctor) => T {
  const made = new Map<Ctor, unknown>();
  const known = (c: Ctor): readonly [unknown, unknown] | undefined => given.find(([k]) => k === c) ?? given.find(([k]) => (typeof k === "string" ? k === c.name : k.name === c.name && (tokenOf(k) === tokenOf(c))));
  const get = (c: Ctor, chain: readonly Ctor[]): unknown => {
    if (made.has(c)) return made.get(c);
    const own = known(c);
    if (chain.includes(c)) refuse("dependency injection failed", [{ code: "PSO_DI_CYCLE", message: `circular dependency: ${[...chain, c].map((x) => x.name).join(" -> ")}` }]);
    const deps = own ? [] : (Reflect.getMetadata("design:paramtypes", c) ?? []) as Ctor[];
    const value = own ? own[1] : new c(...(deps.map((d) => get(d, [...chain, c])) as never[]));
    made.set(c, value);
    return value;
  };
  return <T>(c: Ctor) => get(c, []) as T;
}
