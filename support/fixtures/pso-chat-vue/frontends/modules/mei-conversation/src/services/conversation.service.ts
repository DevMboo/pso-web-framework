import type { PsoApi } from "@pso/frontend";
import type { ChatMessage } from "../models/message.ts";

/**
 * All calls this microfrontend makes to the backend: through the `api` the host provides (credentials, correlation id, timeout, Problem
 * Details). Never build absolute URLs here; room identifiers are encoded.
 */
export const conversationService = (api: PsoApi) => {
  const path = (roomId: string) => `/chat/rooms/${encodeURIComponent(roomId)}/messages`;
  return {
    history: (roomId: string, signal?: AbortSignal) => api.get<{ items: ChatMessage[] }>(path(roomId), signal ? { signal } : {}).then((r) => r.items),
    send: (roomId: string, text: string) => api.post<ChatMessage>(path(roomId), { text }),
  };
};
