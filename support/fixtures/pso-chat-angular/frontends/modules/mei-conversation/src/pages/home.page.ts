import { ChangeDetectionStrategy, Component } from "@angular/core";
import { injectPsoContext } from "@pso/frontend-angular";
import { PsoIcon } from "../app/icon.component";

/** Without a room there is nothing to show: the list of rooms belongs to mei-rooms, mounted at /rooms. */
@Component({
  selector: "mei-conversation-home",
  imports: [PsoIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: "mx-auto block max-w-3xl", "data-pso-framework": "angular" },
  template: `
    <h1 class="text-2xl font-semibold">Conversation</h1>
    <p class="mt-6 rounded-pso border border-dashed border-line p-6 text-sm text-muted">
      Choose a room first.
      <a href="/rooms" class="ml-1 inline-flex items-center gap-1 font-medium text-brand hover:underline" (click)="rooms($event)">See the rooms <pso-icon name="arrow-right" /></a>
    </p>
  `,
})
export default class HomePage {
  private readonly ctx = injectPsoContext();
  protected rooms(event: Event): void { event.preventDefault(); this.ctx().navigate("/rooms"); }
}
