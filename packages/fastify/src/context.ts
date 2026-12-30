import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ActiveRoute } from "@pso/core";
import type { TraceContext } from "@pso/http";

/** The request being handled: what logs, problems and calls to services need to know about it. */
export interface OrchestratorRequest {
  readonly correlationId: string;
  readonly trace: TraceContext;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  /** the route of ROUTES.pso.ts that matched; undefined for a request no route declares */
  route?: ActiveRoute;
}
const store = new AsyncLocalStorage<OrchestratorRequest>();
export const runWithRequest = <T>(r: OrchestratorRequest, fn: () => T): T => store.run(r, fn);
/** The current request, or undefined outside one (start-up, a timer). Concurrent requests never see each other. */
export const currentOrchestratorRequest = (): OrchestratorRequest | undefined => store.getStore();
