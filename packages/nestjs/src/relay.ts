import { HttpError, UpstreamCallError, ValidationError, withStatus, type ActionResult, type UpstreamCallOptions, type UpstreamClient } from "@pso/http";

const KIND: Readonly<Record<number, string>> = { 400: "bad_request", 404: "not_found", 409: "conflict" };
export interface RelayOptions extends Omit<UpstreamCallOptions, "method" | "query"> { query?: Readonly<Record<string, unknown>> }

/**
 * Sends one request on to one service and answers with its status and JSON body: what `pso make:route --upstream` generates. A 400, 404 or
 * 409 of the service is answered with the same status and the service's safe detail; every other failure is the 502/503/504 problem of
 * the framework. The body must have been validated (a DTO) before.
 */
export async function relay(client: UpstreamClient, service: string, method: NonNullable<UpstreamCallOptions["method"]>, path: string, o: RelayOptions = {}): Promise<ActionResult> {
  const repeated = Object.entries(o.query ?? {}).filter(([, v]) => v !== undefined && typeof v !== "string");
  if (repeated.length) throw new ValidationError(repeated.map(([k]) => ({ field: `query.${k}`, message: "must be given once" })));
  try {
    const r = await client.call(service, path, { ...o, method, query: o.query as Record<string, string> | undefined ?? {} });
    return withStatus(r.status, r.data);
  } catch (e) {
    const kind = e instanceof UpstreamCallError && e.kind === "status" ? KIND[e.status ?? 0] : undefined;
    if (!kind) throw e;
    const { status, problem } = e as UpstreamCallError;
    throw new HttpError(status!, kind, problem?.detail ? { detail: problem.detail } : {});
  }
}
