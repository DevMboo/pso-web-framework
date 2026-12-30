import type { IncomingMessage, ServerResponse } from "node:http";
import type { BlockList } from "node:net";
import { createParamDecorator, type CallHandler, type CanActivate, type ExecutionContext, type NestInterceptor } from "@nestjs/common";
import { currentPrincipal, evaluate, isEmptyRequirement, setPrincipal, type Principal, type SecurityRuntime } from "@pso/security";
import { clientAddress, HttpError, log, type RateDecision, type RateLimitConfig, type RateLimiter } from "@pso/http";
import { from, lastValueFrom, type Observable } from "rxjs";
import type { Components } from "./components.ts";
import { currentOrchestratorRequest, type OrchestratorRequest } from "./context.ts";
import { readJsonBody } from "./input.ts";
import { parametersOf, type Ctor } from "./model.ts";
import { isUpload, type Uploads } from "./uploads.ts";

/** The verified caller of the request (undefined on a public route). It never carries the token. */
export const CurrentPrincipal = createParamDecorator((): Principal | undefined => currentPrincipal());

/** The policy of the route refused the request: the answer is the framework's, never a filter of the application. */
export class Refused extends HttpError {
  readonly headers: Readonly<Record<string, string>>;
  constructor(status: number, kind: string, headers: Readonly<Record<string, string>> = {}) { super(status, kind); this.headers = headers; }
}
/** A middleware answered the request itself. */
export class Answered extends Error {}

export const rateHeaders = (d: RateDecision): Record<string, string> => ({ "ratelimit-limit": String(d.limit), ...(d.remaining >= 0 ? { "ratelimit-remaining": String(d.remaining) } : {}), ...(d.allowed ? {} : { "retry-after": String(d.backendFailed ? 1 : d.retryAfterSeconds) }) });
export const rateRefusal = (d: RateDecision): Refused => (d.backendFailed ? new Refused(503, "rate_limit_unavailable", rateHeaders(d)) : new Refused(429, "too_many_requests", rateHeaders(d)));
export interface RateLimiting { config: RateLimitConfig; limiter: RateLimiter | undefined; trusted: BlockList | undefined }

const active = (ctx: ExecutionContext): OrchestratorRequest & { route: NonNullable<OrchestratorRequest["route"]> } => {
  const r = currentOrchestratorRequest();
  // the handler Nest chose must be the one ROUTES.pso.ts declares for this request
  if (!r?.route || (ctx.getClass() as Ctor).name !== r.route.controller || (ctx.getClass().prototype as Record<string, unknown>)[r.route.action] !== ctx.getHandler()) throw new Refused(404, "not_found");
  return r as OrchestratorRequest & { route: NonNullable<OrchestratorRequest["route"]> };
};

/** The policy of the route, before the body is read: who is calling, whether they may, how often, and the middleware the route names. */
export class RouteGuard implements CanActivate {
  private readonly components: Components;
  private readonly security: SecurityRuntime | undefined;
  private readonly rate: RateLimiting;
  constructor(components: Components, security: SecurityRuntime | undefined, rate: RateLimiting) { this.components = components; this.security = security; this.rate = rate; }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const { route, req, res, correlationId } = active(ctx), label = `${route.method} ${route.path}`;
    let principal: Principal | undefined;
    for (const g of route.guards) {
      const r = await this.components.guards.get(g)!(req, route);
      if (r === true) continue;
      if (r === false) throw new Refused(401, "unauthorized");
      if (!r.allow) throw r.status === 403 ? new Refused(403, "forbidden") : new Refused(401, "unauthorized");
      if (r.principal) { principal ??= r.principal; setPrincipal(r.principal); }
    }
    const need = { scopes: route.scopes, roleSets: route.roleSets };
    if (!isEmptyRequirement(need)) {
      if (!principal) { log("warn", "authorization denied: requirements declared but no guard established an identity", { component: "security", route: label, correlationId }); throw new Refused(403, "forbidden"); }
      const d = this.security ? this.security.authorize(principal, need, { route: label, correlationId }) : evaluate(principal, need);
      if (!d.allowed) throw new Refused(403, "forbidden");
    }
    // one caller cannot exhaust another's budget: the identity is known now
    const { config, limiter } = this.rate, own = config.routes.get(label);
    if (limiter && (own || (principal && config.perPrincipal && config.enabled))) {
      const id = principal ? `p:${principal.subject}` : `ip:${clientAddress(req, this.rate.trusted)}`;
      const d = await limiter.check(`${own ? `r:${label}` : "pr"}:${id}`, own ?? config.policy);
      if (!d.allowed) throw rateRefusal(d);
    }
    for (const m of route.middleware) { await this.components.middleware.get(m)!(req, res, route); if (res.writableEnded) throw new Answered(); }
    return true;
  }
}

/** Runs the interceptors the route names around the action (the first is the outermost), and reads the body right before it. */
export class RouteInterceptor implements NestInterceptor {
  private readonly components: Components;
  private readonly maxBody: number;
  private readonly uploads: Uploads;
  constructor(components: Components, maxBody: number, uploads: Uploads) { this.components = components; this.maxBody = maxBody; this.uploads = uploads; }

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const { route, req, res } = active(ctx);
    const action = async (): Promise<unknown> => {
      const body = parametersOf(ctx.getClass() as Ctor, route.action).find((p) => p.body);
      if (body) (req as IncomingMessage & { body?: unknown }).body = isUpload(body.type) ? await this.uploads.read(req, res, body.type) : await readJsonBody(req, this.maxBody);
      return lastValueFrom(next.handle(), { defaultValue: undefined });
    };
    return from(route.interceptors.reduceRight<() => Promise<unknown>>((inner, name) => async () => this.components.interceptors.get(name)!({ req, res: res as ServerResponse, route }, inner), action)());
  }
}
