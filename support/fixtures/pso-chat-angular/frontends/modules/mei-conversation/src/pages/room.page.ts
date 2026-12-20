import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterRenderEffect, computed, inject, signal, viewChild } from "@angular/core";
import { ActivatedRoute } from "@angular/router";
import { PsoApiError, injectPsoContext } from "@pso/frontend-angular";
import { PsoIcon } from "../app/icon.component";
import { MESSAGE_CREATED, roomChannel, type ChatMessage } from "../models/message";
import { conversationService } from "../services/conversation.service";

type Load = { status: "loading" } | { status: "ready"; messages: ChatMessage[] } | { status: "error"; error: PsoApiError | Error };

/**
 * One room: the history from the orchestrator, then every `message.created` of the room's channel as it arrives. The subscription opens
 * before the history is read, so nothing sent in between is lost; a message is shown once even when it arrives both as the answer to our
 * own POST and as an event. Changing room or leaving the page closes the subscription.
 */
@Component({
  selector: "mei-conversation-room",
  imports: [PsoIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: "mx-auto flex max-w-3xl flex-col", "data-pso-framework": "angular" },
  template: `
    <a href="/rooms" class="inline-flex items-center gap-2 text-sm text-muted hover:text-fg" (click)="allRooms($event)"><pso-icon name="arrow-left" /> All rooms</a>
    <div class="mt-3 flex items-center justify-between gap-3">
      <h1 class="text-2xl font-semibold"># {{ roomId() }}</h1>
      <span class="inline-flex items-center gap-2 text-xs text-muted" data-testid="live"><span class="inline-block size-2 rounded-full" [class]="live() ? 'bg-ok' : 'bg-warn'"></span>{{ live() ? "live" : "reconnecting" }}</span>
    </div>
    @switch (state().status) {
      @case ("loading") { <p role="status" class="mt-6 text-sm text-muted">Loading…</p> }
      @case ("error") { <p role="alert" class="mt-6 flex items-center gap-2 text-sm"><span class="text-bad"><pso-icon name="alert-circle" /></span>{{ failure() }}</p> }
      @case ("ready") {
        <ol #list class="mt-4 max-h-[60vh] space-y-3 overflow-y-auto rounded-pso border border-line bg-surface p-4" aria-live="polite" aria-label="Messages">
          @for (m of messages(); track m.id) {
            <li [attr.data-message-id]="m.id">
              <p class="text-xs text-muted"><span class="font-medium text-fg">{{ m.author }}</span> · <time [attr.datetime]="m.sentAt">{{ time(m.sentAt) }}</time></p>
              <p class="mt-0.5 whitespace-pre-wrap break-words">{{ m.text }}</p>
            </li>
          } @empty { <li class="text-sm text-muted">No messages yet. Say hello.</li> }
        </ol>
        @if (canWrite()) {
          <form class="mt-3 flex gap-2" (submit)="submit($event)">
            <label class="sr-only" for="chat-draft">Message</label>
            <input id="chat-draft" [value]="draft()" (input)="draft.set($any($event.target).value)" maxlength="500" autocomplete="off" placeholder="Write a message" class="min-w-0 flex-1 rounded-pso border border-line bg-surface px-3 py-2" />
            <button type="submit" [disabled]="sending() || !draft().trim()" class="rounded-pso bg-brand px-4 py-2 font-medium text-brand-fg disabled:opacity-50">{{ sending() ? "Sending…" : "Send" }}</button>
          </form>
        } @else { <p class="mt-3 text-sm text-muted">You can read this room; sending needs the chat:write permission.</p> }
        @if (sendError()) { <p role="alert" class="mt-2 text-sm text-bad">{{ sendError() }}</p> }
      }
    }
  `,
})
export default class RoomPage {
  /** the `:roomId` of the route, read from the router (works the same in the AOT build and in JIT tests, unlike a signal input) */
  protected readonly roomId = signal("");
  private readonly ctx = injectPsoContext();
  protected readonly state = signal<Load>({ status: "loading" });
  protected readonly messages = computed(() => { const s = this.state(); return s.status === "ready" ? s.messages : []; });
  protected readonly failure = computed(() => { const s = this.state(); return s.status !== "error" ? "" : s.error instanceof PsoApiError && s.error.status === 404 ? "This room does not exist." : s.error.message; });
  // the orchestrator decides; the scope only avoids offering what would be refused
  protected readonly canWrite = computed(() => this.ctx().hasScope("chat:write"));
  protected readonly live = signal(false);
  protected readonly draft = signal("");
  protected readonly sending = signal(false);
  protected readonly sendError = signal("");
  private readonly list = viewChild<ElementRef<HTMLElement>>("list");
  private pending: ChatMessage[] = [];
  private stop: (() => void) | undefined;
  private ctl: AbortController | undefined;

  constructor() {
    // the shell owns the one connection; this only follows its state, for the "live" indicator
    const channels = this.ctx().channels;
    this.live.set(channels.state === "connected");
    const stopState = channels.onStateChange((s) => this.live.set(s === "connected"));
    inject(DestroyRef).onDestroy(() => { this.stop?.(); stopState(); this.ctl?.abort(); });
    // only a new room re-subscribes
    const params = inject(ActivatedRoute).paramMap.subscribe((p) => { const id = p.get("roomId") ?? ""; if (id !== this.roomId()) { this.roomId.set(id); this.open(id); } });
    inject(DestroyRef).onDestroy(() => params.unsubscribe());
    afterRenderEffect(() => { this.messages(); const el = this.list()?.nativeElement; if (el) el.scrollTop = el.scrollHeight; });
  }

  private open(id: string): void {
    this.stop?.(); this.ctl?.abort(); this.pending = [];
    const c = new AbortController(); this.ctl = c;
    this.state.set({ status: "loading" });
    this.stop = this.ctx().channels.subscribe<ChatMessage>(roomChannel(id), (e) => { if (e.type === MESSAGE_CREATED) this.receive(e.payload); });
    conversationService(this.ctx().api).history(id, c.signal).then(
      (items) => { this.state.set({ status: "ready", messages: this.pending.reduce(add, items) }); this.pending = []; },
      (error: Error) => { if (!c.signal.aborted) this.state.set({ status: "error", error }); },
    );
  }

  private receive(m: ChatMessage): void {
    const s = this.state();
    if (s.status === "ready") this.state.set({ status: "ready", messages: add(s.messages, m) });
    else this.pending.push(m);
  }

  protected time(iso: string): string { return new Date(iso).toLocaleTimeString(this.ctx().locale, { hour: "2-digit", minute: "2-digit" }); }
  protected allRooms(event: Event): void { event.preventDefault(); this.ctx().navigate("/rooms"); }

  protected async submit(event: Event): Promise<void> {
    event.preventDefault();
    const text = this.draft().trim();
    if (!text || this.sending()) return;
    this.sending.set(true); this.sendError.set("");
    try {
      this.receive(await conversationService(this.ctx().api).send(this.roomId(), text));
      // [value] is a one-way binding: if the field was typed and sent before a render, the bound value never changed, so clear the form itself
      (event.target as HTMLFormElement).reset(); this.draft.set("");
    }
    catch (e) { this.sendError.set(e instanceof Error ? e.message : String(e)); }
    finally { this.sending.set(false); }
  }
}

const add = (list: ChatMessage[], m: ChatMessage): ChatMessage[] => (list.some((x) => x.id === m.id) ? list : [...list, m].sort((a, b) => a.sentAt.localeCompare(b.sentAt)));
