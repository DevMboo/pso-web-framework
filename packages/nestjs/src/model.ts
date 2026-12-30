import "reflect-metadata";
import { join } from "node:path";
import { Module, RequestMethod, VERSION_NEUTRAL, type DynamicModule, type Type } from "@nestjs/common";
import { HTTP_METHODS, validateModules, type ActiveRoute, type ControllerModel, type Diagnostic, type HttpMethod, type ModelContext, type ModuleDefinition, type ModuleModel, type RouteDecl } from "@pso/core";
import { controllerModel, loadModules } from "@pso/http";

/**
 * MODULE.pso.ts and ROUTES.pso.ts are the authority, exactly as in the PSO orchestrator: the same validator decides which endpoints may
 * exist. What changes is where the controllers' own paths come from: the decorators of NestJS.
 */
export type Ctor = Type<unknown>;
type LoadedModule = ReturnType<typeof loadModules>[number];
/** what Nest records on a controller and on its handlers */
const NEST = { path: "path", method: "method", version: "__version__", args: "__routeArguments__" } as const;
/** the classes NestJS and PSO give to every module; `pso validate` reads the same list from the CLI */
export const BUILTINS = ["UpstreamClient", "Dispatch", "ChannelPublisher", "Reflector", "ModuleRef"] as const;

const handlers = (c: Ctor): Array<[string, object]> => {
  const out = new Map<string, object>();
  for (let p = c.prototype as object | null; p && p !== Object.prototype; p = Object.getPrototypeOf(p) as object | null) {
    for (const n of Object.getOwnPropertyNames(p)) {
      const v = Object.getOwnPropertyDescriptor(p, n)?.value as unknown;
      if (n !== "constructor" && typeof v === "function" && !out.has(n)) out.set(n, v);
    }
  }
  return [...out];
};

/** The PSO model of a controller written with the decorators of NestJS. Scopes, roles and guards named by PSO decorators still add up. */
export function nestControllerModel(c: Ctor): ControllerModel {
  const base = controllerModel(c);
  const prefix = Reflect.getMetadata(NEST.path, c) as unknown;
  return {
    ...base, decorated: typeof prefix === "string", ...(typeof prefix === "string" ? { prefix } : {}),
    actions: handlers(c).map(([name, fn]) => {
      const own = base.actions.find((a) => a.name === name);
      const { method: _m, path: _p, ...policy } = own ?? { name };
      const verb = RequestMethod[Reflect.getMetadata(NEST.method, fn) as number], path = Reflect.getMetadata(NEST.path, fn) as unknown;
      return { ...policy, ...(typeof path === "string" && (HTTP_METHODS as readonly string[]).includes(verb ?? "") ? { method: verb as HttpMethod, path } : {}) };
    }),
  };
}

/** the probes are the framework's: declared here so that no module can take their name or their paths */
const probe = (action: string): RouteDecl => ({ method: "GET", path: `/health/${action}`, controller: "HealthController", action, public: true, guards: [] });
const HEALTH: ModuleModel = {
  dir: "health", hasModule: true, hasRoutes: true, name: "health", controllers: ["HealthController"], providers: [], exports: [], imports: [], routesFromOwnRegistry: true, providerModels: [], undeclaredControllers: [], shapeErrors: [],
  controllerModels: [{ name: "HealthController", decorated: true, prefix: "/health", deps: [], actions: [{ name: "live", method: "GET", path: "/live" }, { name: "ready", method: "GET", path: "/ready" }] }], routes: [probe("live"), probe("ready")],
};

export interface OrchestratorModel { modules: LoadedModule[]; routes: ActiveRoute[]; diagnostics: Diagnostic[]; ok: boolean }

export function loadModel(modulesRoot: string, label: string, routesFile: string, context: Omit<ModelContext, "builtins">): OrchestratorModel {
  const modules = loadModules(modulesRoot, { routesFile, label });
  for (const m of modules) {
    const classes = new Set<Ctor>([...((m.def?.controllers ?? []) as Ctor[]), ...((m.routes?.routes ?? []).map((r) => r.controller as Ctor))]);
    m.model.controllerModels = [...classes].map(nestControllerModel);
  }
  const verdict = validateModules([HEALTH, ...modules.map((m) => m.model)], { ...context, builtins: new Set(BUILTINS) });
  return { modules, routes: verdict.routes.filter((x) => x.module !== HEALTH.dir), diagnostics: verdict.diagnostics, ok: verdict.ok };
}

/** The class and the handler behind an active route. */
export function handlerOf(modules: readonly LoadedModule[], route: ActiveRoute): { controller: Ctor; handler: object } {
  const m = modules.find((x) => x.model.dir === route.module);
  const controller = ((m?.def?.controllers ?? []) as Ctor[]).find((c) => c.name === route.controller)!;
  return { controller, handler: handlers(controller).find(([n]) => n === route.action)![1] };
}

/**
 * Makes Nest see what ROUTES.pso.ts declares and nothing else: a decorated method without a route is not registered, and a route with a
 * version is served under /v<version>.
 */
export function applyRoutes(modules: readonly LoadedModule[], routes: readonly ActiveRoute[]): void {
  const versions = new Map<object, Set<string | typeof VERSION_NEUTRAL>>();
  for (const r of routes) {
    const { handler } = handlerOf(modules, r);
    versions.set(handler, (versions.get(handler) ?? new Set()).add(r.version ?? VERSION_NEUTRAL));
  }
  for (const m of modules) for (const c of (m.def?.controllers ?? []) as Ctor[]) for (const [, fn] of handlers(c)) {
    if (Reflect.getMetadata(NEST.path, fn) === undefined) continue;
    const v = versions.get(fn);
    if (v) Reflect.defineMetadata(NEST.version, [...v], fn); else Reflect.deleteMetadata(NEST.path, fn);
  }
}

/** One Nest module per MODULE.pso.ts, with the same boundaries: a module reaches another one's provider only if that one exports it. */
export function nestModules(modules: readonly LoadedModule[]): DynamicModule[] {
  const made = new Map<string, DynamicModule>();
  const byName = new Map(modules.flatMap((m) => (m.def ? [[m.def.name, m.def] as const] : [])));
  const make = (def: ModuleDefinition): DynamicModule => {
    const known = made.get(def.name);
    if (known) return known;
    const cls = { [def.name]: class {} }[def.name]!;
    Module({})(cls);
    const dyn: DynamicModule = { module: cls, controllers: [...(def.controllers ?? [])] as Ctor[], providers: [...(def.providers ?? []), ...(def.channels ?? [])] as Ctor[], exports: [...(def.exports ?? [])] as Ctor[] };
    made.set(def.name, dyn);
    dyn.imports = (def.imports ?? []).map((i) => make(byName.get(i.name)!));
    return dyn;
  };
  return modules.flatMap((m) => (m.def ? [make(m.def)] : []));
}

/** The parameters of a handler: the kind Nest gives them (3 is `@Body()`), the name they read and the class of their type. */
export function parametersOf(controller: Ctor, action: string): Array<{ body: boolean; name: unknown; type: unknown }> {
  const args = (Reflect.getMetadata(NEST.args, controller, action) ?? {}) as Record<string, { index: number; data?: unknown }>;
  const types = (Reflect.getMetadata("design:paramtypes", controller.prototype as object, action) ?? []) as unknown[];
  return Object.entries(args).map(([k, a]) => ({ body: k.startsWith("3:"), name: a.data, type: types[a.index] }));
}

export interface RouteMatcher { match(method: string, path: string): ActiveRoute | undefined }
const literalFirst = (a: string, b: string): number => {
  const x = a.split("/"), y = b.split("/");
  for (let i = 0; i < Math.min(x.length, y.length); i++) { const p = x[i]!.startsWith(":"), q = y[i]!.startsWith(":"); if (p !== q) return p ? 1 : -1; }
  return 0;
};
/** A fixed segment wins over a parameter in the same place (/products/options before /products/:id), whatever order the code lists them in. */
export const byPrecedence = <T>(items: readonly T[], path: (t: T) => string): T[] => items.map((t, i) => ({ t, i })).sort((a, b) => literalFirst(path(a.t), path(b.t)) || a.i - b.i).map((x) => x.t);

/** Finds the declared route of a request. A path segment is one value: one that hides "/" or a control character matches nothing. */
export function routeMatcher(routes: readonly ActiveRoute[]): RouteMatcher {
  const compiled = byPrecedence(routes, (r) => r.path).map((route) => ({ route, re: new RegExp(`^${route.path.split("/").map((s) => (s.startsWith(":") ? "([^/]+)" : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/")}$`) }));
  return {
    match: (method, path) => compiled.find(({ route, re }) => {
      const m = route.method === method ? re.exec(path) : null;
      // eslint-disable-next-line no-control-regex
      try { return !!m && !m.slice(1).some((v) => /[/\\\u0000-\u001f\u007f]/.test(decodeURIComponent(v))); } catch { return false; }
    })?.route,
  };
}
export const modulesRootOf = (appDir: string, modulesDir: string): string => join(appDir, ...modulesDir.split("/"));
