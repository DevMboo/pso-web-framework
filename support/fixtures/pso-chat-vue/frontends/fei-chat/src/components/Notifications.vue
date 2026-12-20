<script setup lang="ts">
import { useNotifications } from "@pso/frontend-vue";
import PsoIcon from "./PsoIcon";

// Notifications raised by the shell or by any microfrontend (whatever its framework) through the context's `notifications`.
const { items, dismiss } = useNotifications();
const LEVEL = { info: ["info", "text-brand"], success: ["check-circle", "text-ok"], warning: ["alert-triangle", "text-warn"], error: ["alert-circle", "text-bad"] } as const;
</script>

<template>
  <div class="pointer-events-none fixed inset-x-0 bottom-0 z-50 flex flex-col items-end gap-2 p-4" aria-live="polite" aria-atomic="false">
    <div v-for="n in items" :key="n.id" :role="n.level === 'error' ? 'alert' : 'status'" class="pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-pso border border-line bg-surface p-3 shadow-lg">
      <span :class="['mt-0.5 text-xl', LEVEL[n.level][1]]"><PsoIcon :name="LEVEL[n.level][0]" /></span>
      <div class="min-w-0 flex-1 text-sm">
        <p v-if="n.title" class="font-semibold">{{ n.title }}</p>
        <p class="break-words text-fg">{{ n.message }}</p>
      </div>
      <button type="button" class="rounded p-1 text-muted hover:text-fg" aria-label="Dismiss notification" @click="dismiss(n.id)"><PsoIcon name="x" /></button>
    </div>
  </div>
</template>
