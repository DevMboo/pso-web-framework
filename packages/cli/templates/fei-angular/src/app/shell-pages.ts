import { ChangeDetectionStrategy, Component, computed, input, output } from "@angular/core";
import { RouterLink } from "@angular/router";
import { injectAuthCallback, injectFei, injectMeiOutlet } from "@pso/frontend-angular";
import type { RemoteLoadError } from "@pso/frontend-client";
import { PsoIcon } from "./icon.component";

// The pages the shell shows by itself: loading, access denied, not found, a microfrontend that is unavailable, a crash, the sign-in
// callback, and the outlet every microfrontend (of any framework) is mounted in.

const PANEL = "mx-auto mt-16 block max-w-lg rounded-pso border border-line bg-surface p-8 text-center";
const BTN = "mt-6 inline-flex items-center gap-2 rounded-pso bg-brand px-4 py-2 text-sm font-medium text-brand-fg hover:opacity-90";

@Component({
  selector: "app-loading",
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<div role="status" aria-live="polite" class="flex items-center justify-center gap-3 p-16 text-muted"><span class="h-5 w-5 animate-spin rounded-full border-2 border-line border-t-brand" aria-hidden="true"></span><span class="text-sm">{{ label() }}…</span></div>`,
})
export class LoadingPage { readonly label = input("Loading"); }

@Component({
  selector: "app-forbidden",
  imports: [RouterLink, PsoIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<section role="alert" class="${PANEL}"><span class="text-[2.5rem] text-warn"><pso-icon name="lock" /></span><h1 class="mt-4 text-xl font-semibold">Access denied</h1>
    <div class="mt-2 text-sm text-muted"><p>{{ reason() }}</p><p class="mt-2">If you need this area, ask an administrator to grant it. Nothing was changed.</p><a routerLink="/" class="${BTN}">Back to home</a></div></section>`,
})
export class ForbiddenPage { readonly reason = input("You do not have access to this area."); }

@Component({
  selector: "app-not-found",
  imports: [RouterLink, PsoIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<section role="alert" class="${PANEL}"><span class="text-[2.5rem] text-muted"><pso-icon name="compass" /></span><h1 class="mt-4 text-xl font-semibold">Page not found</h1>
    <div class="mt-2 text-sm text-muted"><p>There is nothing at this address.</p><a routerLink="/" class="${BTN}">Back to home</a></div></section>`,
})
export class NotFoundPage {}

const KIND: Record<string, string> = {
  "manifest-unavailable": "The release of this module could not be reached. It may be deploying, or the server is unavailable.",
  "load-failed": "The code of this module could not be loaded.",
  timeout: "The module took too long to load.",
  incompatible: "This module was built for a different version of the application and cannot run here.",
  signature: "The release of this module could not be verified, so it was not loaded.",
  untrusted: "The location of this module is not approved.",
  "manifest-invalid": "The release information of this module is invalid.",
  "bad-module": "This module is not a valid PSO microfrontend.",
  "not-registered": "This module is not registered in the application.",
};

@Component({
  selector: "app-remote-unavailable",
  imports: [PsoIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<section role="alert" class="${PANEL}"><span class="text-[2.5rem] text-warn"><pso-icon name="wifi-off" /></span><h1 class="mt-4 text-xl font-semibold">{{ title() }} is unavailable</h1>
    <div class="mt-2 text-sm text-muted"><p>{{ explanation() }} The rest of the application keeps working.</p>
      @if (reasons().length) { <ul class="mx-auto mt-2 max-w-md list-disc pl-5 text-left">@for (r of reasons(); track r) { <li>{{ r }}</li> }</ul> }
      <details class="mt-3 text-left"><summary class="cursor-pointer text-xs">Technical detail</summary><p class="mt-1 break-words font-mono text-xs">{{ error().message }}</p></details>
      <button type="button" class="${BTN}" (click)="retry.emit()"><pso-icon name="refresh" /> Try again</button></div></section>`,
})
export class RemoteUnavailablePage {
  readonly name = input.required<string>();
  readonly error = input.required<RemoteLoadError | Error>();
  readonly retry = output<void>();
  protected readonly title = computed(() => this.name().replace(/^mei-/, ""));
  protected readonly explanation = computed(() => { const k = (this.error() as RemoteLoadError).kind; return (k && KIND[k]) ?? "This module failed while running."; });
  protected readonly reasons = computed(() => ((this.error() as RemoteLoadError).reasons ?? []).slice(0, 4));
}

@Component({
  selector: "app-crash",
  imports: [PsoIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<section role="alert" class="${PANEL}"><span class="text-[2.5rem] text-bad"><pso-icon name="alert-octagon" /></span><h1 class="mt-4 text-xl font-semibold">Something went wrong</h1>
    <div class="mt-2 text-sm text-muted"><p>The application hit an unexpected error. Your data was not changed by this screen.</p>
      <details class="mt-3 text-left"><summary class="cursor-pointer text-xs">Technical detail</summary><p class="mt-1 break-words font-mono text-xs">{{ error().message }}</p></details>
      <button type="button" class="${BTN}" (click)="reset.emit()"><pso-icon name="refresh" /> Reload this view</button></div></section>`,
})
export class CrashPage { readonly error = input.required<Error>(); readonly reset = output<void>(); }

@Component({
  selector: "app-auth-callback",
  imports: [LoadingPage],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `@if (error(); as e) { <div role="alert" data-pso="auth-error"><h1>Sign-in failed</h1><p>{{ e }}</p><a [attr.href]="loginPath">Try again</a></div> } @else { <app-loading label="Signing in" /> }`,
})
export class AuthCallbackPage { protected readonly error = injectAuthCallback(); protected readonly loginPath = injectFei().runtime.fei.security.loginPath; }

/** The microfrontend of the current route, mounted through the framework-neutral lifecycle (React, Angular or Vue). */
@Component({
  selector: "app-mei-outlet",
  imports: [LoadingPage, RemoteUnavailablePage],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: "block", "[attr.data-pso-outlet]": "mei()" },
  template: `@switch (outlet.state().state) {
    @case ("loading") { <app-loading [label]="'Loading ' + mei()" /> }
    @case ("failed") { <app-remote-unavailable [name]="mei()" [error]="failure()!" (retry)="outlet.retry()" /> }
  }`,
})
export class MeiOutlet {
  readonly mei = input.required<string>();
  protected readonly outlet = injectMeiOutlet(() => this.mei());
  protected readonly failure = computed(() => { const s = this.outlet.state(); return s.state === "failed" ? s.error : null; });
}
