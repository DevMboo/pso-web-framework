import type { IncomingMessage, ServerResponse } from "node:http";
import "reflect-metadata";
import { createParamDecorator, RequestMethod, type CanActivate, type ExecutionContext } from "@nestjs/common";
import { currentPrincipal, describeMissing, evaluate, setPrincipal, type Principal, type Requirement, type SecurityRuntime } from "@pso/security";
import { HttpError, isDto, log } from "@pso/http";
import { currentServiceRequest } from "./context.ts";

const PUBLIC = "pso:nest:public", AUTHENTICATED = "pso:nest:authenticated";
const mark = (key: string) => (): ClassDecorator & MethodDecorator => ((target: object, prop?: string | symbol) => {
  if (prop === undefined) Reflect.defineMetadata(key, true, target); else Reflect.defineMetadata(key, true, target, prop);
}) as ClassDecorator & MethodDecorator;

/** The route needs no caller. The only way to serve a request without a valid token. */
export const Public = mark(PUBLIC);
/** The route needs a valid token and nothing else. Prefer `@RequireScopes(...)` of @pso/security. */
export const Authenticated = mark(AUTHENTICATED);
/** The verified caller of the request (undefined on a public route). It never carries the token. */
export const CurrentPrincipal = createParamDecorator((): Principal | undefined => currentPrincipal());

export interface Access { public: boolean; requirement: Requirement }
type Handler = (...args: unknown[]) => unknown;
type Ctor = new (...args: never[]) => object;

/** What a route declares: class and method requirements add up. `undefined`: it declares nothing. */
export function accessOf(controller: Ctor, method: string): { access: Access | undefined; problem?: string } {
  const at = <T>(key: string): [T | undefined, T | undefined] => [Reflect.getMetadata(key, controller) as T | undefined, Reflect.getMetadata(key, controller.prototype as object, method) as T | undefined];
  const open = at<boolean>(PUBLIC).some(Boolean), any = at<boolean>(AUTHENTICATED).some(Boolean);
  const scopes = at<string[]>("pso:scopes").flatMap((s) => s ?? []);
  const roleSets = at<string[]>("pso:roles").filter((r): r is string[] => !!r?.length);
  const needs = any || scopes.length > 0 || roleSets.length > 0;
  if (open && needs) return { access: undefined, problem: "is @Public() and also requires a caller (@RequireScopes, @RequireRoles or @Authenticated, on the class or the method)" };
  return { access: open || needs ? { public: open, requirement: { scopes: [...new Set(scopes)], roleSets } } : undefined };
}

/** The start-up check: every route of every controller says who may call it. Nothing listens until all of them do. */
export function undeclaredRoutes(controllers: Iterable<Ctor>): string[] {
  const problems: string[] = [];
  for (const c of controllers) {
    const proto = c.prototype as Record<string, unknown>;
    const seen = new Set<string>();
    for (let p: object | null = proto; p && p !== Object.prototype; p = Object.getPrototypeOf(p) as object | null) {
      for (const name of Object.getOwnPropertyNames(p)) {
        if (name === "constructor" || seen.has(name)) continue;
        seen.add(name);
        const fn = Object.getOwnPropertyDescriptor(p, name)?.value as Handler | undefined;
        if (typeof fn !== "function" || Reflect.getMetadata("path", fn) === undefined) continue;
        const verb = RequestMethod[Reflect.getMetadata("method", fn) as number] ?? "GET";
        const where = `${c.name}.${name} (${verb})`;
        const { access, problem } = accessOf(c, name);
        if (problem) problems.push(`${where} ${problem}`);
        else if (!access) problems.push(`${where} does not say who may call it: add @RequireScopes("..."), @RequireRoles("..."), @Authenticated() or @Public()`);
        if ((Reflect.getMetadata("pso:params", proto, name) as unknown[] | undefined)?.length) problems.push(`${where} uses a parameter decorator of the orchestrator: import CurrentPrincipal from "@pso/nestjs" and the others from "@nestjs/common"`);
        problems.push(...untypedBodies(c, name).map((m) => `${where} ${m}`));
      }
    }
  }
  return problems;
}

/** A whole `@Body()` must be a DTO: without one the body would reach the service unchecked. */
function untypedBodies(c: Ctor, name: string): string[] {
  const args = (Reflect.getMetadata("__routeArguments__", c, name) ?? {}) as Record<string, { index: number; data?: unknown }>;
  const types = (Reflect.getMetadata("design:paramtypes", c.prototype as object, name) ?? []) as unknown[];
  // Nest keys an argument as "<kind>:<index>"; the kind of @Body() is 3
  return Object.entries(args).filter(([k]) => k.startsWith("3:")).flatMap(([, a]) => {
    if (a.data !== undefined) return ["reads one member of the body: declare the whole body as a DTO, so unknown members are refused"];
    return isDto(types[a.index]) ? [] : ["has a @Body() whose type is not a class with @Dto() (import the class itself, not with `import type`)"];
  });
}

/** The member of the class that holds this handler (a decorator may have replaced the function, and with it the function's own name). */
function nameOf(c: Ctor, handler: unknown): string {
  for (let p: object | null = c.prototype as object; p && p !== Object.prototype; p = Object.getPrototypeOf(p) as object | null) {
    const hit = Object.getOwnPropertyNames(p).find((n) => Object.getOwnPropertyDescriptor(p, n)?.value === handler);
    if (hit) return hit;
  }
  return "";
}

/** Authenticates every request and decides access before the body is read. No route is reachable without passing here. */
export class AccessGuard implements CanActivate {
  private readonly security: SecurityRuntime | undefined;
  constructor(security: SecurityRuntime | undefined) { this.security = security; }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (ctx.getType() !== "http") return false;
    const req = ctx.switchToHttp().getRequest<IncomingMessage & { route?: { path?: string } }>();
    const { access } = accessOf(ctx.getClass() as Ctor, nameOf(ctx.getClass() as Ctor, ctx.getHandler()));
    const current = currentServiceRequest();
    if (current) { current.route = req.route?.path ?? "(unknown)"; current.public = access?.public === true; }
    if (!access) throw new HttpError(403, "forbidden"); // the start-up check refuses this; a controller added later is still closed
    if (access.public) return true;
    const principal = await this.authenticate(req);
    const decision = this.security ? this.security.authorize(principal, access.requirement, { ...(current?.route ? { route: `${req.method} ${current.route}` } : {}), ...(current ? { correlationId: current.correlationId } : {}) }) : evaluate(principal, access.requirement);
    if (!decision.allowed) {
      log("debug", "access denied", { component: "security", missing: describeMissing(decision.missing), correlationId: current?.correlationId });
      throw new HttpError(403, "forbidden");
    }
    return true;
  }

  /** The caller, or a 401 that never says why (the reason goes to the log). */
  async authenticate(req: IncomingMessage): Promise<Principal> {
    const current = currentServiceRequest();
    const r = await this.security?.authenticate(req, current ? { correlationId: current.correlationId } : {});
    if (!r?.ok) throw new HttpError(401, "unauthorized");
    setPrincipal(r.principal);
    return r.principal;
  }
}

/** Whether a declared route has this path with another method. */
export type OtherMethods = (path: string) => string[];

/** A path no route has: without a valid token the answer is the same 401 as everywhere, so paths cannot be probed anonymously. */
export function unmatchedRequest(guard: AccessGuard, others: OtherMethods, send: (req: IncomingMessage, res: ServerResponse, status: number, kind: string, headers?: Record<string, string>) => void) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try { await guard.authenticate(req); } catch { return send(req, res, 401, "unauthorized"); }
    const allowed = others(((req as { originalUrl?: string }).originalUrl ?? req.url ?? "/").split("?")[0]!);
    if (allowed.length) return send(req, res, 405, "method_not_allowed", { allow: allowed.join(", ") });
    send(req, res, 404, "not_found");
  };
}
