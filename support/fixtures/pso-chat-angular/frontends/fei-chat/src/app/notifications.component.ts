import { ChangeDetectionStrategy, Component } from "@angular/core";
import { injectFei } from "@pso/frontend-angular";
import { PsoIcon } from "./icon.component";

const LEVEL = { info: ["info", "text-brand"], success: ["check-circle", "text-ok"], warning: ["alert-triangle", "text-warn"], error: ["alert-circle", "text-bad"] } as const;

/** Notifications raised by the shell or by any microfrontend (whatever its framework) through the context's `notifications`. */
@Component({
  selector: "app-notifications",
  imports: [PsoIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<div class="pointer-events-none fixed inset-x-0 bottom-0 z-50 flex flex-col items-end gap-2 p-4" aria-live="polite" aria-atomic="false">
    @for (n of fei.notifications(); track n.id) {
      <div [attr.role]="n.level === 'error' ? 'alert' : 'status'" class="pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-pso border border-line bg-surface p-3 shadow-lg">
        <span class="mt-0.5 text-xl" [class]="level[n.level][1]"><pso-icon [name]="level[n.level][0]" /></span>
        <div class="min-w-0 flex-1 text-sm">@if (n.title) { <p class="font-semibold">{{ n.title }}</p> }<p class="break-words text-fg">{{ n.message }}</p></div>
        <button type="button" class="rounded p-1 text-muted hover:text-fg" aria-label="Dismiss notification" (click)="fei.dismiss(n.id)"><pso-icon name="x" /></button>
      </div>
    }
  </div>`,
})
export class Notifications { protected readonly fei = injectFei(); protected readonly level = LEVEL; }
