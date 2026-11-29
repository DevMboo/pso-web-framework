import { CSP_NONCE, ErrorHandler, InjectionToken, inject, provideZonelessChangeDetection, signal, type EnvironmentProviders, type Provider, type Signal, type Type } from "@angular/core";
import { LocationStrategy, type LocationChangeListener } from "@angular/common";
import { createApplication } from "@angular/platform-browser";
import { provideRouter, withComponentInputBinding, type CanMatchFn, type Route, type Routes } from "@angular/router";
import { resolveText, type MeiLocation, type MeiModuleExport, type MeiMountHandle, type MeiMountProps, type MiddlewareDefinition, type PsoContext } from "@pso/frontend";

/**
 * Angular bindings of the PSO frontend ecosystem. This package has no decorators and no Angular-compiled code: it is plain TypeScript over
 * Angular's public functional APIs (createApplication, provideRouter, InjectionToken, inject, signals), so it works with the Angular
 * compiler version the project uses. Components (pages, the shell layout, the outlet) live in the generated project and are compiled
 * ahead of time there by `ngc`.
 */

/** One node of the route table the framework generates from ROUTES.pso.ts (paths relative to the MEI's mount path). */
export interface MeiRouteRecord {
  path: string;
  load?: () => Promise<{ default: Type<unknown> }>;
  redirect?: string;
  title?: string | Record<string, string>;
  scopes?: string[];
  meta?: Record<string, unknown>;
  children?: MeiRouteRecord[];
}

/** The shared application context, as a read-only signal: `ctx = injectPsoContext(); ctx().api.get("/customers")`. */
export const PSO_CONTEXT = new InjectionToken<Signal<PsoContext>>("pso.context");
export function injectPsoContext(): Signal<PsoContext> {
  const c = inject(PSO_CONTEXT, { optional: true });
  if (!c) throw new Error("injectPsoContext: no PSO host. A MEI runs inside its FEI, or inside the standalone development host (pso frontend:dev --standalone).");
  return c;
}

/**
 * The style nonce the PSO site put in the entry page for this response (`<meta name="pso-csp-nonce">`), or null outside a PSO site (the
 * development server has no Content-Security-Policy). Angular puts it on the <style> elements of component styles.
 */
export function cspNonce(): string | null {
  const v = typeof document === "undefined" ? null : document.querySelector<HTMLMetaElement>('meta[name="pso-csp-nonce"]')?.content ?? null;
  return v && /^[A-Za-z0-9+/=_-]{16,}$/.test(v) && v !== "__PSO_CSP_NONCE__" ? v : null;
}

const full = (l: MeiLocation): string => `${l.pathname}${l.search}${l.hash}`;

/**
 * Angular's LocationStrategy, following the host: the host owns the browser history. `pushState`/`replaceState` ask the host to navigate;
 * every location change of the host (back button, the shell, another microfrontend) reaches the Angular router through `sync`.
 */
export class HostLocationStrategy extends LocationStrategy {
  private loc: string;
  private readonly listeners = new Set<LocationChangeListener>();
  private readonly props: () => Pick<MeiMountProps, "location" | "navigate" | "basePath">;
  constructor(props: () => Pick<MeiMountProps, "location" | "navigate" | "basePath">) { super(); this.props = props; this.loc = full(props().location); }
  path(includeHash = false): string { return includeHash ? this.loc : this.loc.split("#")[0]!; }
  prepareExternalUrl(internal: string): string { return `${this.props().basePath.replace(/\/$/, "")}${internal.startsWith("/") ? internal : `/${internal}`}`; }
  getState(): unknown { return null; }
  // the router also "replaces" the current location after its first navigation: the host is not asked to go where it already is
  pushState(_state: unknown, _title: string, url: string, queryParams: string): void { const to = queryParams ? `${url}?${queryParams}` : url; if (to === this.path()) return; this.loc = to; this.props().navigate(to); }
  replaceState(_state: unknown, _title: string, url: string, queryParams: string): void { const to = queryParams ? `${url}?${queryParams}` : url; if (to === this.path()) return; this.loc = to; this.props().navigate(to, { replace: true }); }
  forward(): void { globalThis.history.forward(); }
  back(): void { globalThis.history.back(); }
  override historyGo(n: number): void { globalThis.history.go(n); }
  onPopState(fn: LocationChangeListener): void { this.listeners.add(fn); }
  getBaseHref(): string { return ""; }
  sync(next: MeiLocation): void {
    const n = full(next);
    if (n === this.loc) return;
    this.loc = n;
    for (const fn of [...this.listeners]) fn({ type: "popstate", state: null });
  }
  dispose(): void { this.listeners.clear(); }
}

const allowed = (scopes: readonly string[]): CanMatchFn => () => { const ctx = inject(PSO_CONTEXT)(); return scopes.every((s) => ctx.hasScope(s)); };
const titleOf = (t: string | Record<string, string>) => () => resolveText(t, inject(PSO_CONTEXT)().locale) ?? "";

/** ROUTES.pso.ts paths (`/`, `/:id`) as Angular routes under the mount path; a page the session may not open shows `Denied` instead. */
export function toAngularRoutes(nodes: readonly MeiRouteRecord[], pages: { Denied: Type<unknown> }): Routes {
  return nodes.flatMap((n): Route[] => {
    const path = n.path.replace(/^\/+/, "");
    if (n.redirect) return [{ path, redirectTo: n.redirect, pathMatch: "full" }];
    const children = n.children?.length ? toAngularRoutes(n.children, pages) : undefined;
    const load = n.load;
    const route: Route = {
      path, ...(path === "" && !children ? { pathMatch: "full" as const } : {}),
      ...(load ? { loadComponent: () => load().then((m) => m.default) } : {}),
      ...(children ? { children } : {}),
      ...(n.title !== undefined ? { title: titleOf(n.title) } : {}),
      data: { ...(n.meta ?? {}), ...(n.scopes ? { scopes: n.scopes } : {}) },
    };
    if (!n.scopes?.length) return [route];
    return [{ ...route, canMatch: [allowed(n.scopes)] }, { path, ...(path === "" ? { pathMatch: "full" as const } : {}), component: pages.Denied, data: { scopes: n.scopes } }];
  });
}

export interface CreateMeiModuleInput {
  name: string;
  contract: string;
  routes: MeiRouteRecord[];
  middlewares?: MiddlewareDefinition[];
  /** the root component of the microfrontend: its template contains `<router-outlet />` */
  root: Type<unknown>;
  /** shown for an address of this MEI with no page, and for a page the session lacks the scopes for */
  pages: { NotFound: Type<unknown>; Denied: Type<unknown> };
  /** extra providers of this microfrontend's application */
  providers?: Array<Provider | EnvironmentProviders>;
}
export interface AngularMeiModule extends MeiModuleExport {
  readonly framework: "angular";
  readonly middlewares: ReadonlyArray<MiddlewareDefinition>;
  readonly routes: ReadonlyArray<MeiRouteRecord>;
  mount(element: HTMLElement, props: MeiMountProps): Promise<MeiMountHandle>;
}

/**
 * The default export of `src/module.ts` of an Angular MEI. Each mount is a separate Angular application (zoneless, signals) on the shared
 * platform, with its own router following the host's location and the host's context provided as `injectPsoContext()`.
 */
export function createMeiModule(input: CreateMeiModuleInput): AngularMeiModule {
  async function mount(element: HTMLElement, first: MeiMountProps): Promise<MeiMountHandle> {
    let current = first;
    const ctx = signal<PsoContext>(first.context);
    const strategy = new HostLocationStrategy(() => current);
    const mountPath = first.mountPath.replace(/^\/+/, "");
    const routes: Routes = [
      { path: mountPath, children: [...toAngularRoutes(input.routes, input.pages), { path: "**", component: input.pages.NotFound }] },
      { path: "**", children: [] }, // the host is leaving this MEI: nothing to render until it unmounts it
    ];
    const app = await createApplication({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter(routes, withComponentInputBinding()),
        { provide: CSP_NONCE, useValue: cspNonce() },
        { provide: LocationStrategy, useValue: strategy },
        { provide: PSO_CONTEXT, useValue: ctx.asReadonly() },
        { provide: ErrorHandler, useValue: { handleError: (e: unknown) => current.reportError(e instanceof Error ? e : new Error(String(e))) } },
        ...(input.providers ?? []),
      ],
    });
    const host = document.createElement("pso-mei-root");
    host.dataset["psoMei"] = input.name;
    host.className = "pso-mei";
    element.appendChild(host);
    try { app.bootstrap(input.root, host); } catch (e) { app.destroy(); throw e; }
    return {
      update(p) { current = p; if (ctx() !== p.context) ctx.set(p.context); strategy.sync(p.location); },
      unmount() { app.destroy(); strategy.dispose(); },
    };
  }
  return Object.freeze({ kind: "pso-mei-module" as const, framework: "angular" as const, name: input.name, contract: input.contract, mount, middlewares: Object.freeze([...(input.middlewares ?? [])]), routes: Object.freeze([...input.routes]) });
}
