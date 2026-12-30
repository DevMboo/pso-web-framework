import type { IncomingMessage, ServerResponse } from "node:http";
import { fileFieldsOf, formInput, HttpError, isDto, isMultipart, log, MultipartError, parseMultipart, uploadLimitFor, ValidationError, type HttpLimits, type ParsedMultipart } from "@pso/http";
import { currentOrchestratorRequest } from "./context.ts";

export type DtoClass = new (...args: never[]) => object;
/** A DTO with @FileField or @FilesField: its request is multipart/form-data. */
export const isUpload = (c: unknown): c is DtoClass => isDto(c) && fileFieldsOf(c as DtoClass).size > 0;
/** Requests refused while the client is still sending: the rest of the body is discarded, so the client can read the answer. */
export const unread = new WeakSet<IncomingMessage>();

/**
 * Reads uploads with the parser and the limits of @pso/http: the sizes, the number and the names of the files are checked while they
 * arrive, and each one waits in a temporary file that lives exactly as long as the response.
 */
export class Uploads {
  private readonly limits: HttpLimits;
  private active = 0;
  constructor(limits: HttpLimits) { this.limits = limits; }

  /** The fields and files of the form, ready for the rules of the DTO. */
  async read(req: IncomingMessage, res: ServerResponse, dto: DtoClass): Promise<Record<string, unknown>> {
    const { limits } = this, correlationId = currentOrchestratorRequest()?.correlationId;
    if (!isMultipart(String(req.headers["content-type"] ?? ""))) throw new HttpError(415, "unsupported_media_type");
    if (limits.maxConcurrentUploads > 0 && this.active >= limits.maxConcurrentUploads) { unread.add(req); res.setHeader("retry-after", "1"); throw new HttpError(503, "server_busy"); }
    this.active++;
    if (res.closed) this.active--; else res.once("close", () => { this.active--; });
    const files = fileFieldsOf(dto);
    let parsed: ParsedMultipart;
    try {
      parsed = await parseMultipart(req, {
        limits: { maxTotalBytes: uploadLimitFor(dto, limits), maxFieldBytes: limits.maxBodyBytes, maxParts: limits.maxMultipartParts, maxHeaderBytes: 8192 },
        acceptFile: (name) => { const f = files.get(name); return f ? { maxSize: f.maxSize, maxFiles: f.maxFiles } : undefined; },
      });
    } catch (e) {
      if (!(e instanceof MultipartError)) throw e;
      if (e.failure !== "aborted") unread.add(req);
      log("warn", "upload refused", { correlationId, reason: e.failure });
      switch (e.failure) {
        case "malformed": throw new HttpError(400, "malformed_multipart");
        case "file_too_large": throw new HttpError(413, "file_too_large");
        case "too_large": case "too_many_parts": throw new HttpError(413, "payload_too_large");
        case "too_many_files": throw new ValidationError([{ ...(e.field ? { field: e.field } : {}), message: "has more files than allowed" }]);
        default: throw new HttpError(400, "request_aborted");
      }
    }
    const remove = (): void => { void parsed.dispose(); };
    if (res.closed) remove(); else res.once("close", remove);
    log("debug", "upload received", { correlationId, files: [...parsed.files.values()].reduce((n, l) => n + l.length, 0), fields: parsed.fields.size });
    return formInput(dto, parsed);
  }
}
