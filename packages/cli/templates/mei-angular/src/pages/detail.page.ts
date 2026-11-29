import { ChangeDetectionStrategy, Component, DestroyRef, effect, inject, input, signal } from "@angular/core";
import { RouterLink } from "@angular/router";
import { PsoApiError, injectPsoContext } from "@pso/frontend-angular";
import type { Item } from "../models/item";
import { {{domainCamel}}Service } from "../services/{{domain}}.service";
import { PsoIcon } from "../app/icon.component";

type Load = { status: "loading" } | { status: "ready"; item: Item } | { status: "error"; message: string };

/** One record, at `<mount path>/<id>`: a deep link the host can open directly, with back/forward handled by the host's history. */
@Component({
  selector: "{{name}}-detail",
  imports: [RouterLink, PsoIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: "mx-auto block max-w-4xl", "data-pso-framework": "angular" },
  styleUrl: "./detail.page.css",
  template: `
    <a routerLink=".." class="inline-flex items-center gap-2 text-sm text-muted hover:text-fg"><pso-icon name="arrow-left" /> All {{domain}}</a>
    @switch (state().status) {
      @case ("loading") { <p role="status" class="mt-6 text-sm text-muted">Loading…</p> }
      @case ("error") { <p role="alert" class="mt-6 flex items-center gap-2 text-sm"><span class="text-bad"><pso-icon name="alert-circle" /></span>{{ message() }}</p> }
      @case ("ready") { <h1 class="mt-4 text-2xl font-semibold">{{ item()?.name }}</h1><p class="pso-record-id mt-1 font-mono text-xs text-muted">id {{ item()?.id }}</p> }
    }
  `,
})
export default class DetailPage {
  /** the `:id` of the route (bound by the router) */
  readonly id = input("");
  private readonly ctx = injectPsoContext();
  protected readonly state = signal<Load>({ status: "loading" });
  protected item(): Item | undefined { const s = this.state(); return s.status === "ready" ? s.item : undefined; }
  protected message(): string { const s = this.state(); return s.status === "error" ? s.message : ""; }
  private ctl: AbortController | undefined;
  constructor() {
    inject(DestroyRef).onDestroy(() => this.ctl?.abort());
    effect(() => {
      const id = this.id();
      this.ctl?.abort(); const c = new AbortController(); this.ctl = c;
      this.state.set({ status: "loading" });
      {{domainCamel}}Service(this.ctx().api).findById(id, c.signal).then((item) => this.state.set({ status: "ready", item }), (e: Error) => { if (!c.signal.aborted) this.state.set({ status: "error", message: e instanceof PsoApiError && e.status === 404 ? "This record does not exist." : e.message }); });
    });
  }
}
