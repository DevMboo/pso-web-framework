import { Readable } from "node:stream";
import { HttpError, UpstreamCallError, ValidationError, withStatus, type ActionResult, type UpstreamCallOptions, type UpstreamClient } from "@pso/http";
import { STREAM } from "./upstream.ts";
import { isUpload } from "./uploads.ts";

const KIND: Readonly<Record<number, string>> = { 400: "bad_request", 404: "not_found", 409: "conflict" };
/** what a service may also say about a file: who may store or read it, and which size and type it accepts, are its decisions */
const UPLOAD_KIND: Readonly<Record<number, string>> = { ...KIND, 403: "forbidden", 413: "payload_too_large", 415: "unsupported_media_type" };
const DOWNLOAD_KIND: Readonly<Record<number, string>> = { ...KIND, 403: "forbidden", 416: "the requested range is not available" };
export interface RelayOptions extends Omit<UpstreamCallOptions, "method" | "query"> { query?: Readonly<Record<string, unknown>> }

function queryOf(o: { query?: Readonly<Record<string, unknown>> }): Record<string, string> {
  const repeated = Object.entries(o.query ?? {}).filter(([, v]) => v !== undefined && typeof v !== "string");
  if (repeated.length) throw new ValidationError(repeated.map(([k]) => ({ field: `query.${k}`, message: "must be given once" })));
  return o.query as Record<string, string> | undefined ?? {};
}
/** The refusals of a service that the client may know; every other failure stays what it is. */
function answered(e: unknown, kinds: Readonly<Record<number, string>>): unknown {
  const kind = e instanceof UpstreamCallError && e.kind === "status" ? kinds[e.status ?? 0] : undefined;
  if (!kind) return e;
  const { status, problem } = e as UpstreamCallError;
  return new HttpError(status!, kind, problem?.detail ? { detail: problem.detail } : {});
}

/**
 * Sends one request on to one service and answers with its status and JSON body: what `pso make:route --upstream` generates. A 400, 404 or
 * 409 of the service is answered with the same status and the service's safe detail; every other failure is the 502/503/504 problem of
 * the framework. The body must have been validated (a DTO) before. A DTO with files is sent as multipart/form-data, once: only its
 * declared, valid fields leave, and a 403, 413 or 415 of the service is answered too.
 */
export async function relay(client: UpstreamClient, service: string, method: NonNullable<UpstreamCallOptions["method"]>, path: string, o: RelayOptions = {}): Promise<ActionResult> {
  const query = queryOf(o);
  try {
    const r = await client.call(service, path, { ...o, method, query });
    return withStatus(r.status, r.data);
  } catch (e) { throw answered(e, isUpload((o.body as object | undefined)?.constructor) ? UPLOAD_KIND : KIND); }
}

const DOWNLOAD = Symbol.for("pso.orchestrator.download"); // recognised across two copies of this package, like the results of @pso/http
/** A file on its way to the client: what `relayDownload` returns and an action returns in turn. */
export class Download {
  readonly [DOWNLOAD] = true;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly stream: Readable;
  constructor(status: number, headers: Readonly<Record<string, string>>, stream: Readable) { this.status = status; this.headers = headers; this.stream = stream; }
}
export const isDownload = (v: unknown): v is Download => typeof v === "object" && v !== null && (v as Record<symbol, unknown>)[DOWNLOAD] === true;
export interface RelayDownloadOptions extends Omit<RelayOptions, "body" | "responseType"> {
  /** the largest file, in bytes (default MAX_UPSTREAM_RESPONSE_BYTES) */
  maxResponseBytes?: number;
}
const FILE_HEADERS = ["content-type", "content-length", "content-disposition", "content-range", "accept-ranges", "etag", "last-modified"];

/**
 * Sends a file of a service to the client: what `pso make:route --upstream --download` generates. The file is never held in memory: a slow
 * client slows the reading, and one that goes away stops it. The browser neither guesses the type nor runs the file, and saves it unless
 * the service chose another disposition; it is not stored in a shared cache. A `Range` of the request reaches the service.
 */
export async function relayDownload(client: UpstreamClient, service: string, path: string, o: RelayDownloadOptions = {}): Promise<Download> {
  const query = queryOf(o);
  try {
    const r = await client.call(service, path, { ...o, method: "GET", query, responseType: STREAM as never });
    const { data } = r;
    const stream = data instanceof Readable ? data : Readable.from([Buffer.isBuffer(data) || typeof data === "string" ? Buffer.from(data as string) : Buffer.from(JSON.stringify(data ?? null))]); // a test answers with the content itself
    return new Download(r.status, {
      "content-type": "application/octet-stream", "content-disposition": "attachment", ...Object.fromEntries(FILE_HEADERS.flatMap((k) => (r.headers[k] ? [[k, r.headers[k]]] : []))),
      "x-content-type-options": "nosniff", "content-security-policy": "sandbox", "cache-control": "private, no-store",
    }, stream);
  } catch (e) { throw answered(e, DOWNLOAD_KIND); }
}
