<script setup lang="ts">
import { usePsoContext } from "@pso/frontend-vue";
import PsoIcon from "../components/PsoIcon";

// Without a room there is nothing to show: the list of rooms belongs to mei-rooms, mounted at /rooms.
const ctx = usePsoContext();
</script>

<template>
  <div class="mx-auto max-w-3xl" data-pso-framework="vue">
    <h1 class="text-2xl font-semibold">Conversation</h1>
    <p class="mt-6 rounded-pso border border-dashed border-line p-6 text-sm text-muted">
      Choose a room first.
      <a href="/rooms" class="ml-1 inline-flex items-center gap-1 font-medium text-brand hover:underline" @click.prevent="ctx.navigate('/rooms')">See the rooms <PsoIcon name="arrow-right" /></a>
    </p>
  </div>
</template>
