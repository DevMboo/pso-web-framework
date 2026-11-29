import { createContext, useContext, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import type { PsoContext } from "@pso/frontend";
import type { NotificationStore } from "@pso/frontend-client";

/**
 * The shared application context. The React context object is kept on `globalThis` under a well-known key: if a bundler ever
 * produced two copies of this module (a misconfigured shared singleton), the FEI and the MEI would still talk through ONE context
 * instead of the MEI silently seeing "no host".
 */
const KEY = Symbol.for("@pso/frontend-react/context");
type G = { [KEY]?: React.Context<PsoContext | null> };
export const PsoReactContext: React.Context<PsoContext | null> = ((globalThis as G)[KEY] ??= createContext<PsoContext | null>(null));

export function usePsoContext(): PsoContext {
  const c = useContext(PsoReactContext);
  if (!c) throw new Error("usePsoContext: no PSO host. A MEI runs inside its FEI, or inside the standalone development host (pso frontend:dev --standalone).");
  return c;
}
export const usePsoContextOptional = (): PsoContext | null => useContext(PsoReactContext);

export function useNotificationQueue(store: NotificationStore): { items: ReturnType<NotificationStore["snapshot"]>; dismiss(id: number): void } {
  const items = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  return { items, dismiss: store.dismiss };
}

// framework-neutral pieces, kept importable from here (0.2 API)
export { buildContext, createNotificationStore } from "@pso/frontend-client";
export type { Notification, NotificationStore, ContextSources } from "@pso/frontend-client";
export { resolveText } from "@pso/frontend";

export type PageComponent = ComponentType<{ children?: ReactNode }>;
