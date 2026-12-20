import { ChangeDetectionStrategy, Component, computed, effect, signal } from "@angular/core";
import { NgTemplateOutlet } from "@angular/common";
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from "@angular/router";
import { injectFei } from "@pso/frontend-angular";
import { PsoIcon } from "./icon.component";
import { CrashPage, ForbiddenPage, LoadingPage, NotFoundPage, RemoteUnavailablePage } from "./shell-pages";
import { Notifications } from "./notifications.component";

/**
 * The global layout. The page area follows the navigation gate (`fei.gate()`): a page is shown only after the navigation pipeline allowed it.
 * While nobody is signed in (the sign-in page) the layout renders without navigation.
 */
@Component({
  selector: "app-shell",
  imports: [NgTemplateOutlet, RouterOutlet, RouterLink, RouterLinkActive, PsoIcon, LoadingPage, ForbiddenPage, NotFoundPage, RemoteUnavailablePage, CrashPage, Notifications],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: "./app-shell.component.html",
  styleUrl: "./app-shell.component.css",
})
export class AppShell {
  protected readonly fei = injectFei();
  protected readonly name = this.fei.runtime.fei.name;
  protected readonly anonymous = this.fei.runtime.authentication === "none";
  protected readonly chrome = computed(() => !this.fei.isPublicRoute() && (this.anonymous || this.fei.session().status === "signed-in"));
  protected readonly open = signal(false);
  protected readonly connection = signal(this.fei.runtime.channels.state);
  protected readonly tone = computed(() => (this.connection() === "connected" ? "bg-ok" : this.connection() === "idle" || this.connection() === "closed" ? "bg-line" : "bg-warn"));
  protected readonly gate = this.fei.gate;
  protected readonly denied = computed(() => { const g = this.gate(); return g.type === "denied" ? g : null; });
  protected readonly remoteError = computed(() => { const g = this.gate(); return g.type === "remote-error" ? g : null; });
  protected readonly crash = computed(() => { const g = this.gate(); return g.type === "error" ? g.error : null; });
  protected readonly link = "flex items-center gap-3 rounded-pso px-3 py-2 text-sm font-medium text-muted hover:bg-surface-2 hover:text-fg";

  constructor(router: Router) {
    this.fei.runtime.channels.onStateChange((s) => this.connection.set(s));
    router.events.subscribe((e) => { if (e instanceof NavigationEnd) this.open.set(false); });
    effect(() => { const c = this.fei.breadcrumbs(); document.title = c.length ? `${c[c.length - 1]!.title} · ${this.name}` : this.name; });
  }
}
