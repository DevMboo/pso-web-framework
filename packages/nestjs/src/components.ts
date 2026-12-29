import { createRequire } from "node:module";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { NodeLayout } from "@pso/core";
import { customGuardProvider, isFrameworkGuard, JwtGuard, readAuthenticationMode } from "@pso/security";
import { log, StartupError, type Filter, type Guard, type Interceptor, type Middleware } from "@pso/http";
import { refuse } from "./start-error.ts";

type Kind = "guards" | "middlewares" | "filters" | "interceptors";
export interface Components { guards: Map<string, Guard>; middleware: Map<string, Middleware>; filters: Map<string, Filter>; interceptors: Map<string, Interceptor> }

/** The components routes name: application-wide (src/.app/<kind>) and of one module (src/modules/<module>/<kind>), one namespace per kind. */
export function loadComponents(appDir: string, modulesRoot: string, layout: NodeLayout): Components {
  const req = createRequire(join(appDir, "noop.js"));
  const load = <T>(kind: Kind, suffix: string, what: string): Map<string, T> => {
    const local = layout.moduleDir(kind);
    const dirs = [join(appDir, ...layout.component(kind).split("/")), ...(local && existsSync(modulesRoot) ? readdirSync(modulesRoot).sort().map((m) => join(modulesRoot, m, ...local.split("/"))) : [])];
    const out = new Map<string, T>();
    for (const dir of dirs) {
      if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
      for (const f of readdirSync(dir).filter((x) => x.endsWith(suffix)).sort()) {
        const name = f.slice(0, -suffix.length), value = (req(join(dir, f)) as { default?: T }).default;
        if (typeof value !== "function") throw new StartupError(`${what} "${name}" (${f}) must default-export a function\nnothing was started`, []);
        if (out.has(name)) throw new StartupError(`${what} "${name}" is defined more than once\nnothing was started`, []);
        out.set(name, value);
      }
    }
    return out;
  };
  return { guards: load("guards", ".guard.js", "guard"), middleware: load("middlewares", ".middleware.js", "middleware"), filters: load("filters", ".filter.js", "filter"), interceptors: load("interceptors", ".interceptor.js", "interceptor") };
}

/**
 * The "jwt" guard is the framework's. A project file may replace it only when security.authentication.provider says "custom"; a file that
 * merely exists never changes how requests are authenticated. Returns whether the project's own guard is in use.
 */
export function installJwtGuard(guards: Map<string, Guard>, projectDir: string, env: NodeJS.ProcessEnv, environment: string): boolean {
  const mode = readAuthenticationMode(projectDir, env, env["PSO_ENV"] ?? "development");
  if (mode.issues.length) refuse("the authentication configuration is invalid", mode.issues);
  const project = guards.get("jwt"), custom = project !== undefined && !isFrameworkGuard(project);
  if (custom && mode.provider !== "custom") refuse("an undeclared custom jwt guard was found", [{ code: "PSO_SEC_CUSTOM_GUARD_UNDECLARED", message: 'a project jwt guard replaces the framework authentication but security.authentication.provider is not "custom"; use JwtGuard.create() or declare it' }]);
  if (!custom && mode.provider === "custom") refuse("custom authentication is declared but missing", [{ code: "PSO_SEC_CUSTOM_GUARD_MISSING", message: 'security.authentication.provider is "custom" but guards/jwt.guard.ts does not export a custom guard; there is no silent fallback' }]);
  if (!custom) { guards.set("jwt", JwtGuard.create()); return false; }
  const identity = customGuardProvider(project);
  if (environment === "production" && !identity) refuse("unidentified custom guard in production", [{ code: "PSO_SEC_CUSTOM_GUARD_UNIDENTIFIED", message: "in production a custom guard must be created with CustomGuard.create({ provider, verify })" }]);
  if (identity && mode.customProvider && identity !== mode.customProvider) refuse("custom guard identity mismatch", [{ code: "PSO_SEC_CUSTOM_GUARD_MISMATCH", message: `the custom guard identifies as "${identity}" but security.authentication.customProvider is "${mode.customProvider}"` }]);
  log("warn", "custom authentication is active: the framework JWT guard is replaced", { component: "security", provider: identity ?? mode.customProvider ?? "unidentified", environment });
  return true;
}
