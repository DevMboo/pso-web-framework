import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpException, type ArgumentsHost, type ExceptionFilter } from "@nestjs/common";
import { buildProblem, describeError, eventFailure, HttpError, log, PROBLEM_CONTENT_TYPE, problemKindOf, UpstreamCallError, ValidationError, type FieldError } from "@pso/http";
import { Answered, Refused } from "./access.ts";
import type { Components } from "./components.ts";
import { currentOrchestratorRequest } from "./context.ts";
import { unread } from "./uploads.ts";

export interface ProblemExtra { detail?: string; errors?: ReadonlyArray<FieldError | { field?: string; message: string }>; headers?: Readonly<Record<string, string>> }

/** Answers with an RFC 9457 problem of the PSO catalog. `kind` is a catalog kind or the text an application chose. */
export function sendProblem(req: IncomingMessage, res: ServerResponse, status: number, kind: string, extra: ProblemExtra = {}): void {
  if (res.headersSent) return;
  const instance = (req as { originalUrl?: string }).originalUrl ?? req.url;
  const p = buildProblem(status, kind, { correlationId: currentOrchestratorRequest()?.correlationId ?? "unknown", ...(instance ? { instance } : {}), ...(extra.detail ? { detail: extra.detail } : {}), ...(extra.errors?.length ? { errors: extra.errors } : {}) });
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

/** The catalog kind of the exceptions of NestJS (`throw new NotFoundException("...")`); the message becomes the detail. */
const KIND: Readonly<Record<number, string>> = { 400: "bad_request", 401: "unauthorized", 403: "forbidden", 404: "not_found", 405: "method_not_allowed", 409: "conflict", 413: "payload_too_large", 415: "unsupported_media_type", 429: "too_many_requests", 502: "bad_gateway" };

/**
 * Every error of a request becomes a problem. The filters the route names see it first. An error raised on purpose (`HttpError`, an
 * exception of NestJS) shows the text the application chose; anything else is a 500 that says nothing about its cause: the log does.
 */
export class ProblemFilter implements ExceptionFilter {
  private readonly components: Components;
  private readonly details: boolean;
  constructor(components: Components, details: boolean) { this.components = components; this.details = details; }

  async catch(error: unknown, host: ArgumentsHost): Promise<void> {
    const http = host.switchToHttp(), req = http.getRequest<IncomingMessage>(), res = http.getResponse<ServerResponse>();
    if (error instanceof Answered || res.headersSent) return;
    const ctx = currentOrchestratorRequest(), route = ctx?.route;
    const send = (status: number, kind: string, extra: ProblemExtra = {}): void => sendProblem(req, res, status, kind, extra);
    if (error instanceof Refused) return send(error.status, error.message, { headers: error.headers });
    if (route) for (const f of route.filters) if (await this.components.filters.get(f)!(error, req, res, route)) return;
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
    if (error instanceof HttpException && error.getStatus() < 500) {
      const status = error.getStatus();
      return send(status, KIND[status] ?? error.message, { detail: error.message });
    }
    log("error", "unhandled error in a request", { ...where, ...describeError(error, this.details) });
    send(500, "internal_error");
  }
}
