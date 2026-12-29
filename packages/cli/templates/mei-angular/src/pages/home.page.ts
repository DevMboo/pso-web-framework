import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from "@angular/core";
import { RouterLink } from "@angular/router";
import { PsoApiError, injectPsoContext } from "@pso/frontend-angular";
import type { ItemList } from "../models/item";
import { {{domainCamel}}Service } from "../services/{{domain}}.service";
import { PsoIcon } from "../app/icon.component";

type Load<T> = { status: "loading" } | { status: "ready"; data: T } | { status: "error"; error: PsoApiError | Error };

@Component({
  selector: "{{name}}-home",
  imports: [RouterLink, PsoIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: "mx-auto block max-w-4xl", "data-pso-framework": "angular" },
  // normal Angular component styles: encapsulated by Angular, and allowed by the site's per-response style nonce (see "React, Angular and Vue")
  styles: [`h1 { font-variant-numeric: tabular-nums; } li a:focus-visible { outline-offset: -2px; }`],
  template: `
    <div class="flex items-center justify-between gap-3">
      <h1 class="text-2xl font-semibold">{{Domain}}</h1>
      <button type="button" class="inline-flex items-center gap-2 rounded-pso border border-line px-3 py-1.5 text-sm hover:bg-surface-2" (click)="reload()"><pso-icon name="refresh" /> Refresh</button>
    </div>
    @if (ctx().user; as u) { <p class="mt-1 text-sm text-muted">Signed in as <span class="font-mono">{{ u.id }}</span>@if (ctx().tenant; as t) { · tenant <span class="font-mono">{{ t.id }}</span> } · {{ ctx().permissions.length }} scope(s)</p> }
    @switch (state().status) {
      @case ("loading") { <p role="status" class="mt-6 text-sm text-muted">Loading…</p> }
      @case ("error") {
        <div role="alert" class="mt-6 flex gap-3 rounded-pso border border-line bg-surface p-4 text-sm">
          <span class="mt-0.5 text-xl text-bad"><pso-icon name="alert-circle" /></span>
          <div><p class="font-medium">{{ denied() ? "You are not allowed to see this." : "The {{domain}} could not be loaded." }}</p><p class="mt-1 text-muted">{{ failure() }}</p></div>
        </div>
      }
      @case ("ready") {
        @if (items().length === 0) { <p class="mt-6 rounded-pso border border-dashed border-line p-6 text-sm text-muted">Nothing here yet.</p> }
        @else { <ul class="mt-6 divide-y divide-line rounded-pso border border-line bg-surface">@for (it of items(); track it.id) { <li><a [routerLink]="[it.id]" class="flex items-center justify-between px-4 py-3 text-sm hover:bg-surface-2"><span>{{ it.name }}</span><span class="text-muted"><pso-icon name="chevron-right" /></span></a></li> }</ul> }
        @if (total() > items().length) { <p class="mt-3 text-sm text-muted">Showing {{ items().length }} of {{ total() }}.</p> }
      }
    }
  `,
})
export default class HomePage {
  protected readonly ctx = injectPsoContext();
  protected readonly state = signal<Load<ItemList>>({ status: "loading" });
  protected readonly items = computed(() => { const s = this.state(); return s.status === "ready" ? s.data.items : []; });
  protected readonly total = computed(() => { const s = this.state(); return s.status === "ready" ? s.data.total : 0; });
  protected readonly denied = computed(() => { const s = this.state(); return s.status === "error" && s.error instanceof PsoApiError && s.error.status === 403; });
  protected readonly failure = computed(() => { const s = this.state(); if (s.status !== "error") return ""; const ref = s.error instanceof PsoApiError && s.error.correlationId ? ` (reference ${s.error.correlationId})` : ""; return s.error.message + ref; });
  private ctl: AbortController | undefined;
  constructor() { inject(DestroyRef).onDestroy(() => this.ctl?.abort()); this.reload(); }
  protected reload(): void {
    this.ctl?.abort(); const c = new AbortController(); this.ctl = c;
    this.state.set({ status: "loading" });
    {{domainCamel}}Service(this.ctx().api).findAll(c.signal).then((data) => this.state.set({ status: "ready", data }), (error: Error) => { if (!c.signal.aborted) this.state.set({ status: "error", error }); });
  }
}
