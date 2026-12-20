<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { PsoApiError, usePsoContext } from "@pso/frontend-vue";
import PsoIcon from "../components/PsoIcon";
import { useConversation } from "../composables/useConversation";

const ctx = usePsoContext();
const route = useRoute();
const roomId = computed(() => String(route.params["roomId"] ?? ""));
const { state, live, send } = useConversation(roomId);

// the orchestrator decides; the scope only avoids offering what would be refused
const canWrite = computed(() => ctx.value.hasScope("chat:write"));
const draft = ref("");
const sending = ref(false);
const sendError = ref("");
const list = ref<HTMLElement | null>(null);

const time = (iso: string) => new Date(iso).toLocaleTimeString(ctx.value.locale, { hour: "2-digit", minute: "2-digit" });
const notFound = computed(() => state.value.status === "error" && state.value.error instanceof PsoApiError && state.value.error.status === 404);

watch(() => (state.value.status === "ready" ? state.value.messages.length : 0), async () => { await nextTick(); if (list.value) list.value.scrollTop = list.value.scrollHeight; /* newest message in view */ });

async function submit() {
  const text = draft.value.trim();
  if (!text || sending.value) return;
  sending.value = true; sendError.value = "";
  try { await send(text); draft.value = ""; }
  catch (e) { sendError.value = e instanceof Error ? e.message : String(e); }
  finally { sending.value = false; }
}
</script>

<template>
  <div class="mx-auto flex max-w-3xl flex-col" data-pso-framework="vue">
    <a href="/rooms" class="inline-flex items-center gap-2 text-sm text-muted hover:text-fg" @click.prevent="ctx.navigate('/rooms')"><PsoIcon name="arrow-left" /> All rooms</a>
    <div class="mt-3 flex items-center justify-between gap-3">
      <h1 class="text-2xl font-semibold"># {{ roomId }}</h1>
      <span class="inline-flex items-center gap-2 text-xs text-muted" data-testid="live"><span class="inline-block size-2 rounded-full" :class="live ? 'bg-ok' : 'bg-warn'"></span>{{ live ? "live" : "reconnecting" }}</span>
    </div>

    <p v-if="state.status === 'loading'" role="status" class="mt-6 text-sm text-muted">Loading…</p>
    <p v-else-if="state.status === 'error'" role="alert" class="mt-6 flex items-center gap-2 text-sm"><span class="text-bad"><PsoIcon name="alert-circle" /></span>{{ notFound ? "This room does not exist." : state.error.message }}</p>
    <template v-else>
      <ol ref="list" class="mt-4 max-h-[60vh] space-y-3 overflow-y-auto rounded-pso border border-line bg-surface p-4" aria-live="polite" aria-label="Messages">
        <li v-if="state.messages.length === 0" class="text-sm text-muted">No messages yet. Say hello.</li>
        <li v-for="m in state.messages" :key="m.id" :data-message-id="m.id">
          <p class="text-xs text-muted"><span class="font-medium text-fg">{{ m.author }}</span> · <time :datetime="m.sentAt">{{ time(m.sentAt) }}</time></p>
          <p class="mt-0.5 whitespace-pre-wrap break-words">{{ m.text }}</p>
        </li>
      </ol>

      <form v-if="canWrite" class="mt-3 flex gap-2" @submit.prevent="submit">
        <label class="sr-only" for="chat-draft">Message</label>
        <input id="chat-draft" v-model="draft" maxlength="500" autocomplete="off" placeholder="Write a message" class="min-w-0 flex-1 rounded-pso border border-line bg-surface px-3 py-2" />
        <button type="submit" :disabled="sending || !draft.trim()" class="rounded-pso bg-brand px-4 py-2 font-medium text-brand-fg disabled:opacity-50">{{ sending ? "Sending…" : "Send" }}</button>
      </form>
      <p v-else class="mt-3 text-sm text-muted">You can read this room; sending needs the chat:write permission.</p>
      <p v-if="sendError" role="alert" class="mt-2 text-sm text-bad">{{ sendError }}</p>
    </template>
  </div>
</template>
