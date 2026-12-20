import { onBeforeUnmount, ref, shallowRef, watch, type Ref, type ShallowRef } from "vue";
import { usePsoContext, type PsoApiError } from "@pso/frontend-vue";
import { MESSAGE_CREATED, roomChannel, type ChatMessage } from "../models/message.ts";
import { conversationService } from "../services/conversation.service.ts";

export type Load = { status: "loading" } | { status: "ready"; messages: ChatMessage[] } | { status: "error"; error: PsoApiError | Error };

/**
 * The messages of one room: the history from the orchestrator, then every `message.created` of the room's channel as it arrives.
 * The subscription opens before the history is read, so nothing sent in between is lost; a message is shown once even when it arrives
 * both as the answer to our own POST and as an event. Changing room or leaving the page closes the subscription.
 */
export function useConversation(roomId: Ref<string>): { state: ShallowRef<Load>; live: Ref<boolean>; send(text: string): Promise<void> } {
  const ctx = usePsoContext();
  const state = shallowRef<Load>({ status: "loading" });
  let pending: ChatMessage[] = [];
  let stop: (() => void) | undefined;
  let ctl: AbortController | undefined;
  // the shell owns the one connection; this only follows its state, for the "live" indicator
  const live = ref(ctx.value.channels.state === "connected");
  const stopState = ctx.value.channels.onStateChange((s) => { live.value = s === "connected"; });

  const add = (list: ChatMessage[], m: ChatMessage) => (list.some((x) => x.id === m.id) ? list : [...list, m].sort((a, b) => a.sentAt.localeCompare(b.sentAt)));
  const receive = (m: ChatMessage) => {
    if (state.value.status === "ready") state.value = { status: "ready", messages: add(state.value.messages, m) };
    else pending.push(m);
  };

  watch(roomId, (id) => {
    stop?.(); ctl?.abort(); pending = [];
    const c = new AbortController(); ctl = c;
    state.value = { status: "loading" };
    stop = ctx.value.channels.subscribe<ChatMessage>(roomChannel(id), (e) => { if (e.type === MESSAGE_CREATED) receive(e.payload); });
    conversationService(ctx.value.api).history(id, c.signal).then(
      (items) => { state.value = { status: "ready", messages: pending.reduce(add, items) }; pending = []; },
      (error: Error) => { if (!c.signal.aborted) state.value = { status: "error", error }; },
    );
  }, { immediate: true });
  onBeforeUnmount(() => { stop?.(); stopState(); ctl?.abort(); });

  return {
    state,
    live,
    async send(text: string) { receive(await conversationService(ctx.value.api).send(roomId.value, text)); },
  };
}
