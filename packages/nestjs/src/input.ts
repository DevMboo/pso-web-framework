import "reflect-metadata";
import type { IncomingMessage } from "node:http";
import type { ArgumentMetadata, CallHandler, ExecutionContext, NestInterceptor, PipeTransform } from "@nestjs/common";
import { HttpError, isDto, validateDto, validateParam, ValidationError, type ParamSpec } from "@pso/http";
import { from, mergeMap, type Observable } from "rxjs";

const NORMALIZE = "pso:nest:normalize";
type Normalizer = (value: unknown) => unknown;
/** Prepares the value of a DTO field before its rules are checked. It must accept any value and return what it does not know unchanged. */
export const Normalize = (fn: Normalizer): PropertyDecorator => (target, prop) => {
  Reflect.defineMetadata(NORMALIZE, new Map([...((Reflect.getMetadata(NORMALIZE, target) as Map<string, Normalizer> | undefined) ?? []), [String(prop), fn]]), target);
};
/** Surrounding white space is not part of the text. */
export const Trimmed = (): PropertyDecorator => Normalize((v) => (typeof v === "string" ? v.trim() : v));
/** An exact decimal is text ("49.90"). A JSON number is accepted and becomes the text it was written as. */
export const DecimalText = (): PropertyDecorator => Normalize((v) => (typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : v));

type DtoClass = new (...args: never[]) => object;
function normalized(cls: DtoClass, value: unknown): unknown {
  const rules = Reflect.getMetadata(NORMALIZE, cls.prototype as object) as Map<string, Normalizer> | undefined;
  if (!rules || typeof value !== "object" || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rules.get(k)?.(v) ?? v]));
}

/** Validates every `@Body()` with the DTO rules of @pso/http: all broken rules at once, unknown members refused. */
export class DtoPipe implements PipeTransform {
  async transform(value: unknown, meta: ArgumentMetadata): Promise<unknown> {
    return meta.type === "body" && isDto(meta.metatype) ? validateDto(meta.metatype as DtoClass, normalized(meta.metatype as DtoClass, value)) : value;
  }
}

/** The rule of one path or query value: `@Query("page", check({ type: "integer", min: 0, default: 0 })) page: number`. */
export const check = (spec: ParamSpec): PipeTransform => ({
  transform(value: unknown, meta: ArgumentMetadata): unknown {
    const label = meta.data ?? "value";
    if (value !== undefined && typeof value !== "string") throw new ValidationError([{ field: label, message: "must be given once" }]);
    const r = validateParam(label, value, spec, meta.type === "param");
    if (r.errors.length) throw new ValidationError(r.errors);
    return r.value;
  },
});
/** A UUID in the path or the query. */
export const uuid = (): PipeTransform => check({ pattern: /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/ });

/** The JSON body, never more than `max` bytes in memory. */
export async function readJsonBody(req: IncomingMessage, max: number): Promise<unknown> {
  const tooLarge = (): HttpError => new HttpError(413, "payload_too_large");
  if (Number(req.headers["content-length"] ?? 0) > max) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const c of req as AsyncIterable<Buffer>) {
      size += c.length;
      if (size > max) throw tooLarge();
      chunks.push(c);
    }
  } catch (e) { throw e instanceof HttpError ? e : new HttpError(400, "request_aborted"); }
  if (size === 0) return undefined;
  if (!/^application\/([a-z0-9.-]+\+)?json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "unsupported_media_type");
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) as unknown; } catch { throw new HttpError(400, "invalid_json"); }
}

/** Around every handler, after access was decided: the body is read only now, for a caller who may use the route. */
export class BodyInterceptor implements NestInterceptor {
  private readonly maxBody: number;
  constructor(maxBody: number) { this.maxBody = maxBody; }

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = ctx.switchToHttp().getRequest<IncomingMessage & { body?: unknown }>();
    const read = async (): Promise<void> => { if (!["GET", "HEAD", "DELETE"].includes(req.method ?? "GET")) req.body = await readJsonBody(req, this.maxBody); };
    return from(read()).pipe(mergeMap(() => next.handle()));
  }
}
