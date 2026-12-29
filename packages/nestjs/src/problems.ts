import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpException, type ArgumentsHost, type ExceptionFilter } from "@nestjs/common";
import { buildProblem, describeError, HttpError, log, problemKindOf, PROBLEM_CONTENT_TYPE, UpstreamCallError, ValidationError, type FieldError } from "@pso/http";
import { currentServiceRequest } from "./context.ts";

/** Answers with an RFC 9457 problem (the catalog and the shape of every PSO runtime). `kind` is a catalog kind or an application's text. */
export function sendProblem(req: IncomingMessage, res: ServerResponse, status: number, kind: string, extra: { detail?: string; errors?: readonly FieldError[]; headers?: Readonly<Record<string, string>> } = {}): void {
  if (res.headersSent) { res.destroy(); return; }
  const correlationId = currentServiceRequest()?.correlationId ?? "unknown";
  const p = buildProblem(status, kind, { instance: (req as { originalUrl?: string }).originalUrl ?? req.url ?? "/", correlationId, ...(extra.detail ? { detail: extra.detail } : {}), ...(extra.errors ? { errors: extra.errors } : {}) });
  const body = JSON.stringify(p);
  res.statusCode = p.status;
  if (p.status === 401) res.setHeader("www-authenticate", "Bearer");
  for (const [k, v] of Object.entries(extra.headers ?? {})) res.setHeader(k, v);
  res.setHeader("content-type", PROBLEM_CONTENT_TYPE);
  res.setHeader("content-length", Buffer.byteLength(body));
  res.end(req.method === "HEAD" ? undefined : body);
}

const KIND: Readonly<Record<number, string>> = { 400: "bad_request", 401: "unauthorized", 403: "forbidden", 404: "not_found", 405: "method_not_allowed", 409: "conflict", 413: "payload_too_large", 415: "unsupported_media_type", 429: "too_many_requests", 500: "internal_error", 503: "server_busy" };

/**
 * Every error of a request becomes a problem. Deliberate errors (`HttpError`, Nest's `HttpException`) show the text the application chose;
 * anything else is a 500 that says nothing about the cause: that goes to the log, with the correlation id.
 */
export class ProblemFilter implements ExceptionFilter {
  private readonly details: boolean;
  private readonly unmatched: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  constructor(o: { details: boolean; unmatched: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) { this.details = o.details; this.unmatched = o.unmatched; }

  async catch(error: unknown, host: ArgumentsHost): Promise<void> {
    const http = host.switchToHttp();
    const req = http.getRequest<IncomingMessage>(), res = http.getResponse<ServerResponse>();
    const ctx = currentServiceRequest();
    if (error instanceof HttpException && error.getStatus() === 404 && ctx?.route === undefined) return this.unmatched(req, res);
    if (error instanceof ValidationError) return sendProblem(req, res, 400, "validation_failed", { errors: error.errors });
    if (error instanceof HttpError) return sendProblem(req, res, error.status, error.message, { ...(error.detail ? { detail: error.detail } : {}), ...(error.errors ? { errors: error.errors } : {}), ...(error.status === 413 ? { headers: { connection: "close" } } : {}) });
    if (error instanceof UpstreamCallError) return sendProblem(req, res, 502, problemKindOf(error), error.retryAfterSeconds ? { headers: { "retry-after": String(error.retryAfterSeconds) } } : {});
    if (error instanceof HttpException && error.getStatus() < 500) {
      const status = error.getStatus();
      return sendProblem(req, res, status, KIND[status] ?? error.message, { detail: error.message });
    }
    log("error", "unhandled error", { component: "http", ...(ctx ? { correlationId: ctx.correlationId, route: ctx.route } : {}), ...describeError(error, this.details) });
    sendProblem(req, res, error instanceof HttpException ? error.getStatus() : 500, (error instanceof HttpException ? KIND[error.getStatus()] : undefined) ?? "internal_error");
  }
}
