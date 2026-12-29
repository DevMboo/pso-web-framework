import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { TraceContext } from "@pso/http";

/** The request being handled: what logs, problems and calls to other services need to know about it. */
export interface ServiceRequest {
  readonly correlationId: string;
  readonly trace: TraceContext;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  /** the declared path that matched ("/products/:id"), or undefined while no route has */
  route?: string;
  /** the matched route is `@Public()`: it never carries credentials to another service */
  public?: boolean;
}
const store = new AsyncLocalStorage<ServiceRequest>();
export const runWithServiceRequest = <T>(r: ServiceRequest, fn: () => T): T => store.run(r, fn);
/** The current request, or undefined outside one (start-up, a timer). Concurrent requests never see each other. */
export const currentServiceRequest = (): ServiceRequest | undefined => store.getStore();
