<script setup lang="ts">
import { onBeforeUnmount, shallowRef, watch } from "vue";
import { RouterLink, useRoute } from "vue-router";
import { PsoApiError, useMeiLink, usePsoContext } from "@pso/frontend-vue";
import type { Item } from "../models/item.ts";
import { {{domainCamel}}Service } from "../services/{{domain}}.service.ts";
import PsoIcon from "../components/PsoIcon";

// One record, at `<mount path>/<id>`: a deep link the host can open directly, with back/forward handled by the host's history.
type Load = { status: "loading" } | { status: "ready"; item: Item } | { status: "error"; error: PsoApiError | Error };
const ctx = usePsoContext();
const route = useRoute();
const link = useMeiLink();
const state = shallowRef<Load>({ status: "loading" });
let ctl: AbortController | undefined;
watch(() => String(route.params["id"] ?? ""), (id) => {
  ctl?.abort(); const c = new AbortController(); ctl = c;
  state.value = { status: "loading" };
  {{domainCamel}}Service(ctx.value.api).findById(id, c.signal).then((item) => { state.value = { status: "ready", item }; }, (error: Error) => { if (!c.signal.aborted) state.value = { status: "error", error }; });
}, { immediate: true });
onBeforeUnmount(() => ctl?.abort());
</script>

<template>
  <div class="mx-auto max-w-4xl" data-pso-framework="vue">
    <RouterLink :to="link('/')" class="inline-flex items-center gap-2 text-sm text-muted hover:text-fg"><PsoIcon name="arrow-left" /> All {{domain}}</RouterLink>
    <p v-if="state.status === 'loading'" role="status" class="mt-6 text-sm text-muted">Loading…</p>
    <p v-else-if="state.status === 'error'" role="alert" class="mt-6 flex items-center gap-2 text-sm"><span class="text-bad"><PsoIcon name="alert-circle" /></span>{{ state.error instanceof PsoApiError && state.error.status === 404 ? "This record does not exist." : state.error.message }}</p>
    <template v-else>
      <h1 class="mt-4 text-2xl font-semibold">{{ state.item.name }}</h1>
      <p class="mt-1 font-mono text-xs text-muted">id {{ state.item.id }}</p>
    </template>
  </div>
</template>
