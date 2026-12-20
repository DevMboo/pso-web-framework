import { ChangeDetectionStrategy, Component, input } from "@angular/core";

@Component({
  selector: "mei-conversation-not-found",
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<div role="status" data-pso="mei-not-found"><h2 class="text-lg font-semibold">Page not found</h2><p class="text-sm text-muted">This microfrontend has no page at this address.</p></div>`,
})
export class NotFoundPage {}

@Component({
  selector: "mei-conversation-denied",
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<div role="alert" class="pso-denied" data-pso="route-denied"><h2 class="text-lg font-semibold">Access denied</h2><p class="text-sm text-muted">Your session does not include the scopes this page needs ({{ scopes().join(", ") }}).</p></div>`,
})
export class DeniedPage { readonly scopes = input<string[]>([]); }
