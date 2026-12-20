<script setup lang="ts">
import { RouterLink } from "vue-router";
import { useNavItems, useSession } from "@pso/frontend-vue";
import PsoIcon from "../components/PsoIcon";

const items = useNavItems();
const session = useSession();
</script>

<template>
  <div class="mx-auto max-w-4xl">
    <h1 class="text-2xl font-semibold">Welcome{{ session.user?.name ? `, ${session.user.name}` : "" }}</h1>
    <p v-if="session.user" class="mt-1 text-sm text-muted">Signed in as <span class="font-mono">{{ session.user.id }}</span><template v-if="session.tenant"> · tenant <span class="font-mono">{{ session.tenant.id }}</span></template></p>
    <p v-if="items.length === 0" class="mt-8 rounded-pso border border-dashed border-line p-6 text-sm text-muted">No microfrontend is available to your session yet. Register one with <code>pso fei:register &lt;name&gt;</code>, or ask for the scopes it requires.</p>
    <ul v-else class="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      <li v-for="it in items" :key="it.name">
        <RouterLink :to="it.path" class="group flex h-full flex-col rounded-pso border border-line bg-surface p-4 hover:border-brand">
          <span class="text-2xl text-brand"><PsoIcon :name="it.icon" /></span>
          <span class="mt-3 font-medium">{{ it.title }}</span>
          <span class="mt-1 text-xs text-muted">{{ it.path }}</span>
          <span class="mt-auto self-end text-muted group-hover:text-brand"><PsoIcon name="arrow-right" /></span>
        </RouterLink>
      </li>
    </ul>
  </div>
</template>
