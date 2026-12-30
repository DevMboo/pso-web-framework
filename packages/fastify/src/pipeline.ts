import type { IncomingMessage, ServerResponse } from "node:http";
import type { BlockList } from "node:net";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { ActiveRoute } from "@pso/core";
import { currentPrincipal, evaluate, isEmptyRequirement, setPrincipal, type Principal, type SecurityRuntime } from "@pso/security";
import {
  buildProblem, clientAddress, describeError, eventFailure, HttpError, log, PROBLEM_CONTENT_TYPE, problemKindOf, UpstreamCallError, validateDto, validateParam, ValidationError,
  type FieldError, type FieldValidator, type ParamBinding, type RateDecision, type RateLimitConfig, type RateLimiter,
} from "@pso/http";
import type { Components } from "./components.ts";
import { currentOrchestratorRequest } from "./context.ts";
import { isUpload, unread, type Uploads } from "./uploads.ts";

/** The policy of the route refused the request: the answer is the framework's, never a filter of the application. */
export class Refused extends HttpError {
  readonly headers: Readonly<Record<string, string>>;
  constructor(status: number, kind: string, headers: Readonly<Record<string, string>> = {}) { super(status, kind); this.headers = headers; }
}
export interface RateLimiting { config: RateLimitConfig; limiter: RateLimiter | undefined; trusted: BlockList | undefined }
export const rateHeaders = (d: RateDecision): Record<string, string> => ({ "ratelimit-limit": String(d.limit), ...(d.remaining >= 0 ? { "ratelimit-remaining": String(d.remaining) } : {}), ...(d.allowed ? {} : { "retry-after": String(d.backendFailed ? 1 : d.retryAfterSeconds) }) });
export const rateRefusal = (d: RateDecision): Refused => (d.backendFailed ? new Refused(503, "rate_limit_unavailable", rateHeaders(d)) : new Refused(429, "too_many_requests", rateHeaders(d)));

/**
 * The policy of the route, before the body is read: who is calling, whether they may, how often, and the middleware the route names.
 * True when a middleware answered the request itself.
 */
export async function applyPolicy(route: ActiveRoute, req: IncomingMessage, res: ServerResponse, c: Components, security: SecurityRuntime | undefined, rate: RateLimiting): Promise<boolean> {
  const label = `${route.method} ${route.path}`, correlationId = currentOrchestratorRequest()?.correlationId ?? "unknown";
  let principal: Principal | undefined;
  for (const g of route.guards) {
    const r = await c.guards.get(g)!(req, route);
    if (r === true) continue;
    if (r === false) throw new Refused(401, "unauthorized");
    if (!r.allow) throw r.status === 403 ? new Refused(403, "forbidden") : new Refused(401, "unauthorized");
    if (r.principal) { principal ??= r.principal; setPrincipal(r.principal); }
  }
  const need = { scopes: route.scopes, roleSets: route.roleSets };
  if (!isEmptyRequirement(need)) {
    if (!principal) { log("warn", "authorization denied: requirements declared but no guard established an identity", { component: "security", route: label, correlationId }); throw new Refused(403, "forbidden"); }
    const d = security ? security.authorize(principal, need, { route: label, correlationId }) : evaluate(principal, need);
    if (!d.allowed) throw new Refused(403, "forbidden");
  }
  // one caller cannot exhaust another's budget: the identity is known now
  const { config, limiter } = rate, own = config.routes.get(label);
  if (limiter && (own || (principal && config.perPrincipal && config.enabled))) {
    const id = principal ? `p:${principal.subject}` : `ip:${clientAddress(req, rate.trusted)}`;
    const d = await limiter.check(`${own ? `r:${label}` : "pr"}:${id}`, own ?? config.policy);
    if (!d.allowed) throw rateRefusal(d);
  }
  for (const m of route.middleware) { await c.middleware.get(m)!(req, res, route); if (res.writableEnded) return true; }
  return false;
}

/** The JSON body, never more than `max` bytes in memory. */
export async function readJsonBody(req: IncomingMessage, max: number): Promise<unknown> {
  const tooLarge = (): HttpError => new HttpError(413, "payload_too_large");
  if (Number(req.headers["content-length"] ?? 0) > max) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    // the stream is not destroyed when the limit is passed: the answer has to reach a client that is still sending
    for await (const c of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      size += c.length;
      if (size > max) throw tooLarge();
      chunks.push(c);
    }
  } catch (e) { throw e instanceof HttpError ? e : new HttpError(400, "request_aborted"); }
  if (size === 0) return undefined;
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "unsupported_media_type");
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) as unknown; } catch { throw new HttpError(400, "invalid_json"); }
}

type Resolve = (v: new (...a: never[]) => FieldValidator) => FieldValidator;
/** The arguments of an action. Every broken rule is reported at once; the action never runs with invalid input. */
export async function argumentsOf(params: readonly ParamBinding[], request: FastifyRequest, reply: FastifyReply, maxBody: number, uploads: Uploads, resolve: Resolve): Promise<unknown[]> {
  const args: unknown[] = [], problems: FieldError[] = [];
  let truncated = false;
  for (const p of params) {
    if (p.kind === "param" || p.kind === "query") {
      const label = `${p.kind === "param" ? "path" : "query"}.${p.name}`, raw = ((p.kind === "param" ? request.params : request.query) as Record<string, unknown>)[p.name!];
      if (raw !== undefined && typeof raw !== "string") { problems.push({ field: label, message: "must be given once" }); continue; }
      if (!p.spec) { args[p.index] = raw; continue; }
      const r = validateParam(label, raw, p.spec, p.kind === "param");
      problems.push(...r.errors); args[p.index] = r.value;
    } else if (p.kind === "body") {
      const input = isUpload(p.dto) ? await uploads.read(request.raw, reply.raw, p.dto) : await readJsonBody(request.raw, maxBody);
      request.body = input;
      if (input === undefined) { problems.push({ message: "a JSON request body is required" } as FieldError); continue; }
      try { args[p.index] = await validateDto(p.dto as new () => object, input, resolve); }
      catch (e) { if (!(e instanceof ValidationError)) throw e; problems.push(...e.errors as FieldError[]); truncated ||= e.truncated; }
    } else args[p.index] = p.kind === "req" ? request : p.kind === "res" ? reply : currentPrincipal();
  }
  if (problems.length) throw new ValidationError(problems, truncated);
  return args;
}

export interface ProblemExtra { detail?: string; errors?: ReadonlyArray<FieldError | { field?: string; message: string }>; headers?: Readonly<Record<string, string>> }
/** Answers with an RFC 9457 problem of the PSO catalog. `kind` is a catalog kind or the text an application chose. */
export function sendProblem(req: IncomingMessage, res: ServerResponse, status: number, kind: string, extra: ProblemExtra = {}): void {
  if (res.headersSent) return;
  const p = buildProblem(status, kind, { correlationId: currentOrchestratorRequest()?.correlationId ?? "unknown", ...(req.url ? { instance: req.url } : {}), ...(extra.detail ? { detail: extra.detail } : {}), ...(extra.errors?.length ? { errors: extra.errors } : {}) });
  const body = JSON.stringify(p);
  for (const [k, v] of Object.entries(extra.headers ?? {})) res.setHeader(k, v);
  if (p.status === 401) res.setHeader("www-authenticate", "Bearer");
  res.writeHead(p.status, { "content-type": PROBLEM_CONTENT_TYPE, "content-length": Buffer.byteLength(body) });
  res.end(body);
  if ((p.status === 413 || unread.has(req)) && !req.readableEnded) drain(req, res);
}
/** The client is still sending a body nobody will read: it is discarded (bounded in size and time), so the client can read the answer. */
function drain(req: IncomingMessage, res: ServerResponse): void {
  res.once("finish", () => {
    let discarded = 0;
    const stop = (): void => { clearTimeout(timer); req.destroy(); };
    const timer = setTimeout(stop, 1000);
    timer.unref();
    req.on("data", (c: Buffer) => { discarded += c.length; if (discarded > 1_048_576) stop(); }).once("end", stop).once("error", stop).resume();
  });
}

/** The catalog kind of an error Fastify or a plugin raised with a 4xx `statusCode`. */
const KIND: Readonly<Record<number, string>> = { 400: "bad_request", 401: "unauthorized", 403: "forbidden", 404: "not_found", 405: "method_not_allowed", 409: "conflict", 413: "payload_too_large", 415: "unsupported_media_type", 429: "too_many_requests" };
/**
 * Every error of a request becomes a problem. The filters the route names see it first. An error raised on purpose (`HttpError`) shows the
 * text the application chose; an unexpected one is a 500 that says nothing about its cause: the log does.
 */
export async function answerError(error: unknown, req: IncomingMessage, res: ServerResponse, c: Components, details: boolean): Promise<void> {
  if (res.headersSent) return;
  const ctx = currentOrchestratorRequest(), route = ctx?.route;
  const send = (status: number, kind: string, extra: ProblemExtra = {}): void => sendProblem(req, res, status, kind, extra);
  if (error instanceof Refused) return send(error.status, error.message, { headers: error.headers });
  if (route) for (const f of route.filters) if (await c.filters.get(f)!(error, req, res, route)) return;
  if (error instanceof ValidationError) return send(400, "validation_failed", { errors: error.truncated ? [...error.errors, { message: "more errors were found and are not listed" }] : error.errors });
  if (error instanceof HttpError) return send(error.status, error.message, { ...(error.detail ? { detail: error.detail } : {}), ...(error.errors ? { errors: error.errors } : {}) });
  const where = { component: route ? `${route.controller}.${route.action}` : "request", correlationId: ctx?.correlationId, traceId: ctx?.trace.traceId, route: route ? `${route.method} ${route.path}` : undefined };
  const event = eventFailure(error);
  if (event) {
    log("warn", "an event could not be published and the action did not handle it", { ...where, reason: (error as { code?: string }).code });
    return send(event.status, event.message);
  }
  if (error instanceof UpstreamCallError) {
    const kind = problemKindOf(error); // a stable problem, never the body the service answered
    log(kind === "upstream_policy" ? "error" : "warn", "an upstream call failed and the action did not handle it", { ...where, service: error.service, reason: error.kind, ...(error.status ? { status: error.status } : {}), problem: kind });
    return send(502, kind, error.circuitOpen && error.retryAfterSeconds !== undefined ? { headers: { "retry-after": String(error.retryAfterSeconds) } } : {});
  }
  const status = (error as { statusCode?: unknown } | undefined)?.statusCode;
  if (typeof status === "number" && KIND[status]) return send(status, KIND[status]!); // the message of a library may quote the request
  log("error", "unhandled error in a request", { ...where, ...describeError(error, details) });
  send(500, "internal_error");
}
