import type { PsoApi } from "@pso/frontend";
import type { Room } from "../models/room.ts";

/**
 * All calls this microfrontend makes to the backend. They go to the orchestrator through the `api` the host provides: the client adds the
 * credentials, a correlation id, a timeout and turns RFC 9457 Problem Details into typed errors. Never build absolute URLs here.
 */
export const roomsService = (api: PsoApi) => ({
  findAll: (signal?: AbortSignal) => api.get<{ items: Room[] }>("/chat/rooms", signal ? { signal } : {}).then((r) => r.items),
});
