import { ChangeDetectionStrategy, Component } from "@angular/core";
import { RouterLink } from "@angular/router";
import { injectFei } from "@pso/frontend-angular";
import { PsoIcon } from "../app/icon.component";

@Component({
  selector: "app-home",
  imports: [RouterLink, PsoIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<div class="mx-auto max-w-4xl">
    <h1 class="text-2xl font-semibold">Welcome{{ fei.session().user?.name ? ", " + fei.session().user?.name : "" }}</h1>
    @if (fei.session().user; as u) { <p class="mt-1 text-sm text-muted">Signed in as <span class="font-mono">{{ u.id }}</span>@if (fei.session().tenant; as t) { · tenant <span class="font-mono">{{ t.id }}</span> }</p> }
    @if (fei.navItems().length === 0) {
      <p class="mt-8 rounded-pso border border-dashed border-line p-6 text-sm text-muted">No microfrontend is available to your session yet. Register one with <code>pso fei:register &lt;name&gt;</code>, or ask for the scopes it requires.</p>
    } @else {
      <ul class="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        @for (it of fei.navItems(); track it.name) {
          <li><a [routerLink]="it.path" class="group flex h-full flex-col rounded-pso border border-line bg-surface p-4 hover:border-brand">
            <span class="text-2xl text-brand"><pso-icon [name]="it.icon" /></span><span class="mt-3 font-medium">{{ it.title }}</span><span class="mt-1 text-xs text-muted">{{ it.path }}</span>
            <span class="mt-auto self-end text-muted group-hover:text-brand"><pso-icon name="arrow-right" /></span></a></li>
        }
      </ul>
    }
  </div>`,
})
export default class HomePage { protected readonly fei = injectFei(); }
