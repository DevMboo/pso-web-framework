import { onBeforeUnmount, ref, shallowRef, watch, type Ref, type ShallowRef } from "vue";
import { usePsoContext, type PsoApiError } from "@pso/frontend-vue";
import type { ItemList } from "../models/item.ts";
import { {{domainCamel}}Service } from "../services/{{domain}}.service.ts";

export type Load<T> = { status: "loading" } | { status: "ready"; data: T } | { status: "error"; error: PsoApiError | Error };

/** Loads the list, cancels the request when the page goes away or reloads, and exposes `reload`. */
export function use{{Domain}}(): { state: ShallowRef<Load<ItemList>>; reload(): void; n: Ref<number> } {
  const ctx = usePsoContext();
  const state = shallowRef<Load<ItemList>>({ status: "loading" });
  const n = ref(0);
  let ctl: AbortController | undefined;
  watch([() => ctx.value.api, n], ([api]) => {
    ctl?.abort(); const c = new AbortController(); ctl = c;
    state.value = { status: "loading" };
    {{domainCamel}}Service(api).findAll(c.signal).then((data) => { state.value = { status: "ready", data }; }, (error: Error) => { if (!c.signal.aborted) state.value = { status: "error", error }; });
  }, { immediate: true });
  onBeforeUnmount(() => ctl?.abort());
  return { state, reload: () => { n.value++; }, n };
}
