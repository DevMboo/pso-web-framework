<script setup lang="ts">
import { computed } from "vue";
import { RouterLink } from "vue-router";
import { PsoApiError, useMeiLink, usePsoContext } from "@pso/frontend-vue";
import PsoIcon from "../components/PsoIcon";
import { use{{Domain}} } from "../composables/use{{Domain}}";

const ctx = usePsoContext();
const link = useMeiLink();
const { state, reload } = use{{Domain}}();
const denied = computed(() => state.value.status === "error" && state.value.error instanceof PsoApiError && state.value.error.status === 403);
const reference = computed(() => (state.value.status === "error" && state.value.error instanceof PsoApiError && state.value.error.correlationId ? ` (reference ${state.value.error.correlationId})` : ""));
</script>

<template>
  <div class="mx-auto max-w-4xl" data-pso-framework="vue">
    <div class="flex items-center justify-between gap-3">
      <h1 class="text-2xl font-semibold">{{Domain}}</h1>
      <button type="button" class="inline-flex items-center gap-2 rounded-pso border border-line px-3 py-1.5 text-sm hover:bg-surface-2" @click="reload"><PsoIcon name="refresh" /> Refresh</button>
    </div>
    <p v-if="ctx.user" class="mt-1 text-sm text-muted">Signed in as <span class="font-mono">{{ ctx.user.id }}</span><template v-if="ctx.tenant"> · tenant <span class="font-mono">{{ ctx.tenant.id }}</span></template> · {{ ctx.permissions.length }} scope(s)</p>

    <p v-if="state.status === 'loading'" role="status" class="mt-6 text-sm text-muted">Loading…</p>
    <div v-else-if="state.status === 'error'" role="alert" class="mt-6 flex gap-3 rounded-pso border border-line bg-surface p-4 text-sm">
      <span class="mt-0.5 text-xl text-bad"><PsoIcon name="alert-circle" /></span>
      <div>
        <p class="font-medium">{{ denied ? "You are not allowed to see this." : "The {{domain}} could not be loaded." }}</p>
        <p class="mt-1 text-muted">{{ state.error.message }}{{ reference }}</p>
      </div>
    </div>
    <p v-else-if="state.data.items.length === 0" class="mt-6 rounded-pso border border-dashed border-line p-6 text-sm text-muted">Nothing here yet.</p>
    <ul v-else class="mt-6 divide-y divide-line rounded-pso border border-line bg-surface">
      <li v-for="it in state.data.items" :key="it.id"><RouterLink :to="link(encodeURIComponent(it.id))" class="flex items-center justify-between px-4 py-3 text-sm hover:bg-surface-2"><span>{{ it.name }}</span><span class="text-muted"><PsoIcon name="chevron-right" /></span></RouterLink></li>
    </ul>
    <p v-if="state.status === 'ready' && state.data.total > state.data.items.length" class="mt-3 text-sm text-muted">Showing {{ state.data.items.length }} of {{ state.data.total }}.</p>
  </div>
</template>
