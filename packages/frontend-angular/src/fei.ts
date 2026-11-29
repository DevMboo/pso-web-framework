import {
  CSP_NONCE, DestroyRef, ElementRef, InjectionToken, afterNextRender, computed, inject, provideZonelessChangeDetection, signal, type EnvironmentProviders, type Provider, type Signal, type Type,
} from "@angular/core";
import { APP_BASE_HREF } from "@angular/common";
import { createApplication } from "@angular/platform-browser";
import { NavigationEnd, Router, provideRouter, withComponentInputBinding, type Route, type Routes, type UrlMatcher, type UrlSegment } from "@angular/router";
import { ownerOf, type FrontendRoute, type FrontendRuntimeConfig, type MiddlewareDefinition, type PsoContext } from "@pso/frontend";
import {
  createFeiRuntime, createMeiOutlet, parseAppPath, type FeiRuntime, type FeiRuntimeDefinition, type FederationRuntime, type GateResult, type NavItem, type Notification,
  type OutletState, type SessionState, type ThemePreference,
} from "@pso/frontend-client";
import { PSO_CONTEXT, cspNonce } from "./mei.ts";

declare const __PSO_DEV__: boolean | undefined;
declare const __PSO_ALLOW_DEV_TOKEN__: boolean | undefined;
declare const __PSO_BASE_PATH__: string | undefined;
const IS_DEV = typeof __PSO_DEV__ !== "undefined" && __PSO_DEV__;
const ALLOW_DEV_TOKEN = IS_DEV || (typeof __PSO_ALLOW_DEV_TOKEN__ !== "undefined" && __PSO_ALLOW_DEV_TOKEN__);

/** A route of the shell itself: the generated table of ROUTES.pso.ts. */
export interface FeiRouteRecord { path: string; load?: () => Promise<{ default: Type<unknown> }>; redirect?: string; title?: string | Record<string, string>; scopes?: string[]; public?: boolean; meta?: Record<string, string | number | boolean>; children?: FeiRouteRecord[] }

/** The shell's pages. Each is an Angular component of the project (AOT-compiled there). Inputs are bound from route data. */
export interface ShellPages {
  Login: Type<unknown>;
  /** input: reason */
  Forbidden: Type<unknown>;
  NotFound: Type<unknown>;
  /** uses injectAuthCallback() */
  AuthCallback: Type<unknown>;
  /** uses injectMeiOutlet(); input: mei */
  MeiOutlet: Type<unknown>;
}

/** The decision for the current location, as the shell template renders it. */
export type GateView = { type: "checking" } | { type: "show" } | { type: "denied"; status: 401 | 403 | 404; reason: string } | { type: "remote-error"; remote: string; error: Error } | { type: "error"; error: Error };

/** What the shell's components use (a MEI sees only PsoContext). */
export interface PsoFeiShell {
  readonly runtime: FeiRuntime;
  readonly session: Signal<SessionState>;
  readonly gate: Signal<GateView>;
  readonly navItems: Signal<NavItem[]>;
  readonly theme: Signal<"light" | "dark">;
  readonly themePreference: Signal<ThemePreference>;
  readonly notifications: Signal<readonly Notification[]>;
  readonly isPublicRoute: Signal<boolean>;
  readonly breadcrumbs: Signal<Array<{ path: string; title: string }>>;
  readonly devTokenAllowed: boolean;
  readonly devBuild: boolean;
  setTheme(t: ThemePreference): void;
  dismiss(id: number): void;
  signIn(returnTo?: string): Promise<void>;
  signInWithToken(token: string): void;
  signOut(): Promise<void>;
  /** try again after a failure shown by the gate */
  retry(): void;
}
export const PSO_FEI = new InjectionToken<PsoFeiShell>("pso.fei");
export const injectFei = (): PsoFeiShell => inject(PSO_FEI);

/**
 * For the project's MeiOutlet component: mounts the microfrontend of the current route into the component's element (any framework, through
 * the lifecycle), keeps it in step with the router and the context, and cleans up when the component is destroyed. Call it in a field initializer.
 */
export function injectMeiOutlet(name: () => string): { state: Signal<OutletState>; retry(): void } {
  const fei = inject(PSO_FEI); const el = inject(ElementRef<HTMLElement>); const router = inject(Router); const ctx = inject(PSO_CONTEXT); const destroy = inject(DestroyRef);
  const state = signal<OutletState>({ state: "loading" });
  let outlet: ReturnType<typeof createMeiOutlet> | undefined;
  const props = () => {
    const n = name();
    return { context: ctx(), mountPath: fei.runtime.fei.microfrontends.find((m) => m.name === n)?.path ?? "/", basePath: fei.runtime.basePath, location: parseAppPath(router.url), navigate: (to: string, o?: { replace?: boolean }) => ctx().navigate(to, o) };
  };
  afterNextRender(() => { outlet = createMeiOutlet({ name: name(), loader: fei.runtime.loader, element: el.nativeElement as HTMLElement, props, onState: (s) => state.set(s) }); });
  const sub = router.events.subscribe((e) => { if (e instanceof NavigationEnd) outlet?.refresh(); });
  const offCtx = fei.runtime.subscribe(() => outlet?.refresh());
  destroy.onDestroy(() => { sub.unsubscribe(); offCtx(); void outlet?.destroy(); });
  return { state: state.asReadonly(), retry: () => outlet?.retry() };
}

/** For the project's AuthCallback component: completes the OIDC sign-in once and continues at the requested page. */
export function injectAuthCallback(): Signal<string | null> {
  const fei = inject(PSO_FEI); const router = inject(Router);
  const error = signal<string | null>(null);
  const search = globalThis.location.search;
  afterNextRender(() => {
    if (!globalThis.location.pathname.endsWith("/auth/callback")) return;
    fei.runtime.completeSignIn(search).then((to) => router.navigateByUrl(to, { replaceUrl: true }), (e: Error) => error.set(e.message));
  });
  return error.asReadonly();
}

/** Matches a microfrontend's mount path and everything below it (one route, so in-MEI navigation keeps the outlet). */
export function mountMatcher(path: string): UrlMatcher {
  const parts = path.split("/").filter(Boolean);
  return (segments: UrlSegment[]) => (segments.length >= parts.length && parts.every((p, i) => segments[i]!.path === p) ? { consumed: segments } : null);
}

export interface StartFeiOptions {
  fei: FeiRuntimeDefinition;
  customMiddlewares?: Record<string, MiddlewareDefinition>;
  feiRoutes?: FeiRouteRecord[];
  /** the root component: the layout of the application. Its template renders according to `injectFei().gate()` and contains `<router-outlet />` */
  shell: Type<unknown>;
  pages: ShellPages;
  /** shown when the shell itself cannot start (no configuration, refused configuration): a plain message is written into the page */
  mount?: HTMLElement;
  providers?: Array<Provider | EnvironmentProviders>;
  runtimeConfig?: FrontendRuntimeConfig;
  federation?: FederationRuntime;
}

function ownRoutes(rs: readonly FeiRouteRecord[]): Routes {
  return rs.map((r): Route => {
    const path = r.path.replace(/^\/+/, "");
    if (r.redirect) return { path, redirectTo: r.redirect, pathMatch: "full" };
    const load = r.load;
    return { path, ...(path === "" && !r.children?.length ? { pathMatch: "full" as const } : {}), ...(load ? { loadComponent: () => load().then((m) => m.default) } : {}), ...(r.children?.length ? { children: ownRoutes(r.children) } : {}) };
  });
}
const toDecl = (rs: readonly FeiRouteRecord[]): FrontendRoute[] => rs.map((r) => ({ path: r.path, ...(r.redirect ? { redirect: r.redirect } : {}), ...(r.load ? { page: "./page" } : {}), ...(r.title !== undefined ? { title: r.title } : {}), ...(r.scopes ? { scopes: r.scopes } : {}), ...(r.public ? { public: true } : {}), ...(r.meta ? { meta: r.meta } : {}), ...(r.children ? { children: toDecl(r.children) } : {}) }));

function crashPage(container: HTMLElement, e: Error): void {
  const box = document.createElement("div"); box.setAttribute("role", "alert"); box.dataset["pso"] = "shell-crash";
  const h = document.createElement("h1"); h.textContent = "This application could not start";
  const p = document.createElement("p"); p.textContent = e.message;
  box.append(h, p); container.replaceChildren(box);
}

/** Builds and renders an Angular application shell. `src/main.ts` is just this call. */
export async function startFei(o: StartFeiOptions): Promise<{ unmount(): void }> {
  const base = typeof __PSO_BASE_PATH__ !== "undefined" ? __PSO_BASE_PATH__ : "/";
  const container = o.mount ?? document.getElementById("root")!;
  let rt: FeiRuntime | undefined;
  try {
    rt = await createFeiRuntime({ fei: o.fei, framework: "angular", ...(o.customMiddlewares ? { customMiddlewares: o.customMiddlewares } : {}), routes: toDecl(o.feiRoutes ?? []), basePath: base, ...(o.runtimeConfig ? { runtimeConfig: o.runtimeConfig } : {}), ...(o.federation ? { federation: o.federation } : {}), devBuild: IS_DEV, allowDevToken: ALLOW_DEV_TOKEN });
  } catch (e) { crashPage(container, e as Error); throw e; }
  if (!rt) return { unmount() { /* on the way to the identity provider */ } };
  const runtime = rt;
  const loginInMei = !!ownerOf(runtime.fei.microfrontends.map((m) => ({ name: m.name, path: m.path })), runtime.fei.security.loginPath);
  const routes: Routes = [
    ...(loginInMei ? [] : [{ path: runtime.fei.security.loginPath.replace(/^\/+/, ""), component: o.pages.Login }]),
    { path: "auth/callback", component: o.pages.AuthCallback },
    { path: "forbidden", component: o.pages.Forbidden, data: { reason: "You do not have access to this area." } },
    ...ownRoutes(o.feiRoutes ?? []),
    ...runtime.fei.microfrontends.map((m): Route => ({ matcher: mountMatcher(m.path), component: o.pages.MeiOutlet, data: { mei: m.name } })),
    { path: "**", component: o.pages.NotFound },
  ];

  // reactive state of the shell, fed by the runtime
  const tick = signal(0);
  const session = signal(runtime.session());
  const url = signal(runtime.appPath(location.pathname) + location.search);
  const offRt = runtime.subscribe(() => { session.set(runtime.session()); tick.update((n) => n + 1); });
  const gate = signal<GateView>({ type: "checking" });
  const attempt = signal(0);
  const shell: PsoFeiShell = {
    runtime, session: session.asReadonly(), gate: gate.asReadonly(),
    navItems: computed(() => { tick(); session(); return runtime.navItems(); }),
    theme: computed(() => { tick(); return runtime.theme.get(); }),
    themePreference: computed(() => { tick(); return runtime.theme.preference(); }),
    notifications: computed(() => { tick(); return runtime.notifications.snapshot(); }),
    isPublicRoute: computed(() => runtime.isPublic(url().split(/[?#]/)[0]!)),
    breadcrumbs: computed(() => { tick(); return runtime.breadcrumbs(url().split(/[?#]/)[0]!); }),
    devTokenAllowed: runtime.devTokenAllowed, devBuild: IS_DEV,
    setTheme: runtime.theme.set, dismiss: runtime.notifications.dismiss,
    signIn: (r) => runtime.auth.signIn(r), signInWithToken: (t) => runtime.auth.signInWithToken(t), signOut: () => runtime.auth.signOut(),
    retry: () => { attempt.update((n) => n + 1); evaluate(); },
  };

  const app = await createApplication({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter(routes, withComponentInputBinding()),
      { provide: APP_BASE_HREF, useValue: base },
      { provide: CSP_NONCE, useValue: cspNonce() },
      { provide: PSO_FEI, useValue: shell },
      provideShellContext(),
      ...(o.providers ?? []),
    ],
  });
  const router = app.injector.get(Router);
  const ctx = computed<PsoContext>(() => { tick(); session(); url(); return runtime.context({ navigate: (to, n) => { void router.navigateByUrl(to, { replaceUrl: n?.replace ?? false }); } }); });
  // the context is provided once the application exists (it navigates with the application's router)
  app.injector.get(PSO_CONTEXT_HOLDER).set(ctx);

  // the navigation gate: every location runs the pipeline; the page is shown once it may be shown
  let prev: string | undefined; let ctl: AbortController | undefined; let shown: GateResult | undefined; let gen = 0;
  const run = () => {
    ctl?.abort(); const c = new AbortController(); ctl = c; const g = ++gen;
    const loc = parseAppPath(url());
    const owner = ownerOf(runtime.fei.microfrontends.map((m) => ({ name: m.name, path: m.path })), loc.pathname)?.name;
    if (!(shown?.type === "continue" && owner && shown.owner === owner)) gate.set({ type: "checking" });
    runtime.check(loc, { ...(prev ? { from: prev } : {}), signal: c.signal, force: attempt() > 0 }).then((r) => {
      if (c.signal.aborted || g !== gen) return;
      prev = loc.pathname; shown = r;
      if (r.type === "redirect") { void router.navigateByUrl(r.to, { replaceUrl: true }); return; }
      gate.set(r.type === "continue" ? { type: "show" } : r.type === "denied" ? (r.status === 404 ? { type: "denied", status: 404, reason: "not found" } : { type: "denied", status: r.status, reason: r.reason }) : r.remote ? { type: "remote-error", remote: r.remote, error: r.error } : { type: "error", error: r.error });
    }, (e: Error) => { if (e.name !== "NavigationCancelled" && !c.signal.aborted) gate.set({ type: "error", error: e }); });
  };
  let lastKey = "";
  function evaluate(): void { evaluateNow(); }
  const evaluateNow = () => { const s = session(); const k = `${url()}|${s.status}|${s.scopes.join(",")}|${attempt()}`; if (k !== lastKey) { lastKey = k; run(); } };
  const sub = router.events.subscribe((e) => { if (e instanceof NavigationEnd) { url.set(e.urlAfterRedirects); evaluate(); } });
  const offAuth = runtime.auth.subscribe(() => queueMicrotask(evaluate));
  const offSignedOut = runtime.onSignedOut((to) => { if (to) void router.navigateByUrl(to, { replaceUrl: true }); }, () => url());

  const host = document.createElement("pso-fei-root");
  container.replaceChildren(host);
  app.bootstrap(o.shell, host);
  return { unmount() { sub.unsubscribe(); offAuth(); offSignedOut(); offRt(); app.destroy(); runtime.dispose(); } };
}

/** Holds the shell's context signal so PSO_CONTEXT can be provided before the router exists. */
class ContextHolder { private s?: Signal<PsoContext>; set(s: Signal<PsoContext>): void { this.s = s; } get(): PsoContext { if (!this.s) throw new Error("the PSO context is not ready"); return this.s(); } }
export const PSO_CONTEXT_HOLDER = new InjectionToken<ContextHolder>("pso.context.holder", { providedIn: "root", factory: () => new ContextHolder() });
/** The shell provides PSO_CONTEXT to its own pages and outlets through the holder (see startFei). */
export const provideShellContext = (): Provider => ({ provide: PSO_CONTEXT, useFactory: () => { const h = inject(PSO_CONTEXT_HOLDER); return computed(() => h.get()); } });
