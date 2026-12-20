import { ChangeDetectionStrategy, Component } from "@angular/core";
import { RouterOutlet } from "@angular/router";
import { injectPsoContext } from "@pso/frontend-angular";

/** The root of this microfrontend: its pages render in the router outlet. It never creates a router or a history of its own. */
@Component({
  selector: "mei-conversation-root",
  imports: [RouterOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { "[attr.data-pso-theme]": "ctx().theme" },
  template: `<router-outlet />`,
})
export class MeiRoot { protected readonly ctx = injectPsoContext(); }
