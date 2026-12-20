<script setup lang="ts">
import { computed } from "vue";
import { PsoApiError, usePsoContext } from "@pso/frontend-vue";
import PsoIcon from "../components/PsoIcon";
import { useRooms } from "../composables/useRooms";

const ctx = usePsoContext();
const { state, reload } = useRooms();
const denied = computed(() => state.value.status === "error" && state.value.error instanceof PsoApiError && state.value.error.status === 403);
const reference = computed(() => (state.value.status === "error" && state.value.error instanceof PsoApiError && state.value.error.correlationId ? ` (reference ${state.value.error.correlationId})` : ""));
// the conversation belongs to another microfrontend (mei-conversation, mounted at /conversation): the host navigates there
const conversationPath = (id: string) => `/conversation/${encodeURIComponent(id)}`;
const open = (id: string) => ctx.value.navigate(conversationPath(id));
</script>

<template>
  <div class="mx-auto max-w-3xl" data-pso-framework="vue">
    <div class="flex items-center justify-between gap-3">
      <h1 class="text-2xl font-semibold">Rooms</h1>
      <button type="button" class="inline-flex items-center gap-2 rounded-pso border border-line px-3 py-1.5 text-sm hover:bg-surface-2" @click="reload"><PsoIcon name="refresh" /> Refresh</button>
    </div>
    <p v-if="ctx.user" class="mt-1 text-sm text-muted">Signed in as <span class="font-mono">{{ ctx.user.id }}</span></p>

    <p v-if="state.status === 'loading'" role="status" class="mt-6 text-sm text-muted">Loading…</p>
    <div v-else-if="state.status === 'error'" role="alert" class="mt-6 flex gap-3 rounded-pso border border-line bg-surface p-4 text-sm">
      <span class="mt-0.5 text-xl text-bad"><PsoIcon name="alert-circle" /></span>
      <div>
        <p class="font-medium">{{ denied ? "You are not allowed to see the rooms." : "The rooms could not be loaded." }}</p>
        <p class="mt-1 text-muted">{{ state.error.message }}{{ reference }}</p>
      </div>
    </div>
    <p v-else-if="state.data.length === 0" class="mt-6 rounded-pso border border-dashed border-line p-6 text-sm text-muted">No rooms yet.</p>
    <ul v-else class="mt-6 divide-y divide-line rounded-pso border border-line bg-surface">
      <li v-for="room in state.data" :key="room.id">
        <a :href="conversationPath(room.id)" class="flex items-center justify-between gap-4 px-4 py-3 hover:bg-surface-2" @click.prevent="open(room.id)">
          <span>
            <span class="block font-medium"># {{ room.name }}</span>
            <span class="block text-sm text-muted">{{ room.topic }}</span>
          </span>
          <span class="text-muted"><PsoIcon name="chevron-right" /></span>
        </a>
      </li>
    </ul>
  </div>
</template>
