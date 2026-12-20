import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from "@angular/core";
import { PsoApiError, injectPsoContext } from "@pso/frontend-angular";
import type { Room } from "../models/room";
import { roomsService } from "../services/rooms.service";
import { PsoIcon } from "../app/icon.component";

type Load<T> = { status: "loading" } | { status: "ready"; data: T } | { status: "error"; error: PsoApiError | Error };

@Component({
  selector: "mei-rooms-home",
  imports: [PsoIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: "mx-auto block max-w-3xl", "data-pso-framework": "angular" },
  template: `
    <div class="flex items-center justify-between gap-3">
      <h1 class="text-2xl font-semibold">Rooms</h1>
      <button type="button" class="inline-flex items-center gap-2 rounded-pso border border-line px-3 py-1.5 text-sm hover:bg-surface-2" (click)="reload()"><pso-icon name="refresh" /> Refresh</button>
    </div>
    @if (ctx().user; as u) { <p class="mt-1 text-sm text-muted">Signed in as <span class="font-mono">{{ u.id }}</span></p> }
    @switch (state().status) {
      @case ("loading") { <p role="status" class="mt-6 text-sm text-muted">Loading…</p> }
      @case ("error") {
        <div role="alert" class="mt-6 flex gap-3 rounded-pso border border-line bg-surface p-4 text-sm">
          <span class="mt-0.5 text-xl text-bad"><pso-icon name="alert-circle" /></span>
          <div><p class="font-medium">{{ denied() ? "You are not allowed to see the rooms." : "The rooms could not be loaded." }}</p><p class="mt-1 text-muted">{{ failure() }}</p></div>
        </div>
      }
      @case ("ready") {
        @if (rooms().length === 0) { <p class="mt-6 rounded-pso border border-dashed border-line p-6 text-sm text-muted">No rooms yet.</p> }
        @else {
          <ul class="mt-6 divide-y divide-line rounded-pso border border-line bg-surface">
            @for (room of rooms(); track room.id) {
              <li>
                <a [attr.href]="conversationPath(room.id)" class="flex items-center justify-between gap-4 px-4 py-3 hover:bg-surface-2" (click)="open($event, room.id)">
                  <span><span class="block font-medium"># {{ room.name }}</span><span class="block text-sm text-muted">{{ room.topic }}</span></span>
                  <span class="text-muted"><pso-icon name="chevron-right" /></span>
                </a>
              </li>
            }
          </ul>
        }
      }
    }
  `,
})
export default class HomePage {
  protected readonly ctx = injectPsoContext();
  protected readonly state = signal<Load<Room[]>>({ status: "loading" });
  protected readonly rooms = computed(() => { const s = this.state(); return s.status === "ready" ? s.data : []; });
  protected readonly denied = computed(() => { const s = this.state(); return s.status === "error" && s.error instanceof PsoApiError && s.error.status === 403; });
  protected readonly failure = computed(() => { const s = this.state(); if (s.status !== "error") return ""; const ref = s.error instanceof PsoApiError && s.error.correlationId ? ` (reference ${s.error.correlationId})` : ""; return s.error.message + ref; });
  private ctl: AbortController | undefined;
  constructor() { inject(DestroyRef).onDestroy(() => this.ctl?.abort()); this.reload(); }
  protected reload(): void {
    this.ctl?.abort(); const c = new AbortController(); this.ctl = c;
    this.state.set({ status: "loading" });
    roomsService(this.ctx().api).findAll(c.signal).then((data) => this.state.set({ status: "ready", data }), (error: Error) => { if (!c.signal.aborted) this.state.set({ status: "error", error }); });
  }
  // the conversation belongs to another microfrontend (mei-conversation, mounted at /conversation): the host navigates there
  protected conversationPath(id: string): string { return `/conversation/${encodeURIComponent(id)}`; }
  protected open(event: Event, id: string): void { event.preventDefault(); this.ctx().navigate(this.conversationPath(id)); }
}
