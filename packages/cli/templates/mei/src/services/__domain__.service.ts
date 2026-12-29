import type { PsoApi } from "@pso/frontend";
import type { Item, ItemList } from "../models/item.ts";

/** The orchestrator answers with a plain list, or with a page (`{ items, totalItems }`) as the reference CRUD does: both become an ItemList. */
function toItemList(answer: Item[] | { items: Item[]; totalItems?: number }): ItemList {
  const items = Array.isArray(answer) ? answer : answer?.items;
  if (!Array.isArray(items)) throw new Error("The answer is not a list of records.");
  return { items, total: Array.isArray(answer) ? items.length : answer.totalItems ?? items.length };
}

/**
 * All calls this microfrontend makes to the backend. They go to the orchestrator through the `api` the host provides: the client adds the
 * credentials, a correlation id, a timeout and turns RFC 9457 Problem Details into typed errors. Never build absolute URLs here.
 */
export const {{domainCamel}}Service = (api: PsoApi) => ({
  findAll: async (signal?: AbortSignal) => toItemList(await api.get<Parameters<typeof toItemList>[0]>("/{{domain}}", signal ? { signal } : {})),
  findById: (id: string, signal?: AbortSignal) => api.get<Item>(`/{{domain}}/${encodeURIComponent(id)}`, signal ? { signal } : {}),
});
