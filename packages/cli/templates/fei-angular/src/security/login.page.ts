import { ChangeDetectionStrategy, Component, computed, inject, signal } from "@angular/core";
import { ActivatedRoute, Router } from "@angular/router";
import { injectFei } from "@pso/frontend-angular";
import { safeReturnTo } from "@pso/frontend-client";
import { PsoIcon } from "../app/icon.component";

/** Sign-in. The provider comes from the runtime configuration: OpenID Connect (Authorization Code + PKCE) or, in development builds only, a pasted token. */
@Component({
  selector: "app-login",
  imports: [PsoIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<main class="mx-auto mt-16 block w-full max-w-md px-4"><div class="rounded-pso border border-line bg-surface p-6">
    <h1 class="text-xl font-semibold">Sign in to {{ app }}</h1>
    @if (fei.session().status === "expired") { <p role="alert" class="mt-3 rounded-pso bg-surface-2 p-3 text-sm text-warn">Your session ended. Sign in again to continue.</p> }
    @if (kind === "oidc") {
      <p class="mt-2 text-sm text-muted">You will be redirected to your identity provider.</p>
      <button type="button" class="inline-flex items-center gap-2 rounded-pso bg-brand px-4 py-2 text-sm font-medium text-brand-fg hover:opacity-90 disabled:opacity-50 mt-6" [disabled]="fei.session().status === 'authenticating'" (click)="continueOidc()"><pso-icon name="log-in" /> Continue</button>
    } @else if (fei.devTokenAllowed) {
      <form class="mt-4" (submit)="useToken($event)">
        <label for="dev-token" class="text-sm font-medium">Development token</label>
        <p class="mb-2 text-xs text-muted">Create one with <code>pso dev:token</code> (with <code>pso.infra.json</code>: <code>pso infra:token --user &lt;name&gt;</code>). It is kept in this tab only: closing the tab or signing out ends the session.</p>
        <textarea id="dev-token" rows="5" class="block w-full rounded-pso border border-line bg-surface px-3 py-2 font-mono text-xs text-fg" spellcheck="false" autocomplete="off" [value]="token()" (input)="token.set($any($event.target).value)"></textarea>
        <button type="submit" class="mt-4 inline-flex items-center gap-2 rounded-pso bg-brand px-4 py-2 text-sm font-medium text-brand-fg hover:opacity-90 disabled:opacity-50" [disabled]="!token().trim()"><pso-icon name="key" /> Start session</button>
      </form>
    } @else {
      <p class="mt-3 text-sm text-muted">Sign-in is not configured for this environment. Ask the operator to publish the authentication settings of the application.</p>
    }
    @if (message(); as m) { <p id="login-error" role="alert" class="mt-4 text-sm text-bad">{{ m }}</p> }
  </div></main>`,
})
export class LoginPage {
  protected readonly fei = injectFei();
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  protected readonly app = this.fei.runtime.fei.name.replace(/^fei-/, "");
  protected readonly kind = this.fei.runtime.config.auth?.kind ?? "none";
  protected readonly token = signal("");
  protected readonly error = signal<string | null>(null);
  protected readonly message = computed(() => this.error() ?? this.fei.session().error ?? null);
  private returnTo(): string { return safeReturnTo(this.route.snapshot.queryParamMap.get("returnTo")); }
  protected continueOidc(): void { this.error.set(null); this.fei.signIn(this.returnTo()).catch((e: Error) => this.error.set(e.message)); }
  protected useToken(e: Event): void {
    e.preventDefault();
    try { this.fei.signInWithToken(this.token()); this.token.set(""); void this.router.navigateByUrl(this.returnTo(), { replaceUrl: true }); }
    catch (x) { this.error.set((x as Error).message); }
  }
}
