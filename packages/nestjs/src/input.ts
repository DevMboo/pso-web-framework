import type { IncomingMessage } from "node:http";
import type { ArgumentMetadata, PipeTransform } from "@nestjs/common";
import { HttpError, isDto, validateDto, validateParam, ValidationError, type FieldValidator, type ParamSpec } from "@pso/http";

type DtoClass = new (...args: never[]) => object;
type Resolve = (v: new (...a: never[]) => FieldValidator) => FieldValidator;

/** Validates every `@Body()` with the DTO rules of @pso/http: all the broken rules at once, unknown members refused. */
export class DtoPipe implements PipeTransform {
  private readonly resolve: Resolve;
  constructor(resolve: Resolve) { this.resolve = resolve; }
  async transform(value: unknown, meta: ArgumentMetadata): Promise<unknown> {
    if (meta.type !== "body" || !isDto(meta.metatype)) return value;
    if (value === undefined) throw new ValidationError([{ message: "a JSON request body is required" }]);
    return validateDto(meta.metatype as DtoClass, value, this.resolve);
  }
}

/** The rule of one path or query value, with the options of the PSO orchestrator: `@Query("page", check({ type: "integer", min: 0, default: 0 })) page: number`. */
export const check = (spec: ParamSpec): PipeTransform => ({
  transform(value: unknown, meta: ArgumentMetadata): unknown {
    const label = `${meta.type === "param" ? "path" : meta.type}.${meta.data ?? "value"}`;
    if (value !== undefined && typeof value !== "string") throw new ValidationError([{ field: label, message: "must be given once" }]);
    const r = validateParam(label, value, spec, meta.type === "param");
    if (r.errors.length) throw new ValidationError(r.errors);
    return r.value;
  },
});
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/** A UUID in the path or the query. */
export const uuid = (): PipeTransform => check({ type: "string", pattern: UUID });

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
