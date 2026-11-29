import {
  BUILTIN_MIDDLEWARES, breadcrumbsFor, flattenRoutes, isPublicRoute, isSafeRedirect, matchRoute, ownerOf, resolveText, runNavigation,
  type FrontendFramework, type FrontendRoute, type FrontendRuntimeConfig, type MeiModuleExport, type MicrofrontendEntry, type MiddlewareDefinition,
  type NavigationOutcome, type NavigationTarget, type PsoContext, type ResolvedRoute,
} from "@pso/frontend";
import { createApiClient } from "./api.ts";
import { createAuthManager, type AuthConfig, type AuthManager, type SessionState } from "./auth.ts";
import { createChannelsManager, type ChannelsManager } from "./channels.ts";
import { buildContext, createNotificationStore, type NotificationStore } from "./context.ts";
import { defaultMiddlewares, safeReturnTo, type TelemetryEvent } from "./middlewares.ts";
import { createRemoteLoader, type FederationRuntime, type RemoteLoader, type RemoteStatus } from "./remote.ts";

/**
 * The framework-neutral core of a FEI (application shell). Everything a shell does that is not drawing: the runtime configuration, the
 * session (OIDC or development token), the orchestrator client, the single Channels connection, the microfrontend loader, the navigation
 * pipeline (built-in and custom middlewares, then the microfrontend's own), the theme, telemetry and the context every MEI receives.
 *
 * The React, Angular and Vue bindings are thin layers over this object, so the three kinds of shell make the same decisions.
 */

export interface FeiRuntimeDefinition {
  name: string;
  framework?: FrontendFramework;
  orchestrator: { service: string; basePath: string };
  security: { authentication: "jwt" | "none"; session: "centralized" | "none"; loginPath: string };
  locale: { default: string; supported?: string[] };
  middlewares: string[];
  microfrontends: Array<MicrofrontendEntry & { loading: "lazy" | "eager"; nav: boolean }>;
}

export interface CreateFeiRuntimeOptions {
  fei: FeiRuntimeDefinition;
  framework: FrontendFramework;
  customMiddlewares?: Record<string, MiddlewareDefinition>;
  /** the shell's own routes as data (ROUTES.pso.ts): used for public-route and scope decisions */
  routes?: FrontendRoute[];
  /** loaded from `${basePath}pso-runtime-config.json` when omitted */
  runtimeConfig?: FrontendRuntimeConfig;
  federation?: FederationRuntime;
  /** the base path the shell was built with (`/` or `/commerce/`) */
  basePath: string;
  /** a development build (the dev server) */
  devBuild: boolean;
  /** this build accepts development tokens (development builds, or a build made with PSO_ALLOW_DEV_TOKEN=1) */
  allowDevToken: boolean;
  fetch?: typeof fetch;
}

export class FeiStartError extends Error { constructor(message: string) { super(message); this.name = "FeiStartError"; } }

export type Theme = "light" | "dark";
export type ThemePreference = Theme | "system";
export interface ThemeController { get(): Theme; preference(): ThemePreference; set(t: ThemePreference): void; subscribe(cb: () => void): () => void }

/** The decision for one location. `module` is the microfrontend that owns it, already loaded (and authorized). */
export type GateResult =
  | { type: "continue"; owner?: string; module?: MeiModuleExport }
  | { type: "redirect"; to: string }
  | { type: "denied"; status: 401 | 403 | 404; reason: string }
  | { type: "error"; error: Error; remote?: string };

export interface AppLocation { pathname: string; search: string; hash: string }
export interface NavItem { name: string; path: string; title: string; icon?: string; enabled: boolean; status: RemoteStatus["state"] }

export interface FeiRuntime {
  readonly fei: FeiRuntimeDefinition;
  readonly framework: FrontendFramework;
  readonly config: FrontendRuntimeConfig;
  readonly basePath: string;
  readonly auth: AuthManager;
  readonly api: ReturnType<typeof createApiClient>;
  readonly channels: ChannelsManager;
  readonly loader: RemoteLoader;
  readonly notifications: NotificationStore;
  readonly theme: ThemeController;
  readonly telemetry: { readonly events: readonly TelemetryEvent[]; log(e: TelemetryEvent): void };
  readonly routes: readonly ResolvedRoute[];
  readonly middlewares: readonly MiddlewareDefinition[];
  /** values the FEI middlewares published for the current navigation (`context.set`) */
  readonly values: { current: Readonly<Record<string, unknown>> };
  readonly devTokenAllowed: boolean;
  /** `none` when the shell runs without sign-in (declared, or switched off for this environment by the runtime configuration) */
  readonly authentication: "jwt" | "none";
  session(): SessionState;
  locale(): string;
  /** a path of the application (without base path) from a browser path */
  appPath(browserPathname: string): string;
  /** may a visitor with no session open this path? */
  isPublic(pathname: string): boolean;
  /** the navigation target the pipeline evaluates for a location */
  target(loc: AppLocation): NavigationTarget;
  /** runs the pipeline for a location: host middlewares, then (authorized) loading the owning MEI and its own middlewares */
  check(loc: AppLocation, o?: { from?: string; signal?: AbortSignal; force?: boolean }): Promise<GateResult>;
  /** the context a MEI receives; `navigate` is the shell router's navigation (checked here: same application only) */
  context(o: { navigate(to: string, o?: { replace?: boolean }): void; correlationId?: string }): PsoContext;
  navItems(): NavItem[];
  breadcrumbs(pathname: string): Array<{ path: string; title: string }>;
  /** finishes an OIDC sign-in on the callback route; resolves to the safe in-application path to continue at */
  completeSignIn(search: string): Promise<string>;
  /** called when the session ends or expires on a protected route; `to` is the sign-in page with the return path */
  onSignedOut(cb: (to: string | undefined) => void, current: () => string): () => void;
  /** notified when the session, a remote's status, the theme or the notifications change */
  subscribe(cb: () => void): () => void;
  dispose(): void;
}

export async function loadRuntimeConfig(base: string, fetchImpl: typeof fetch = (...a) => fetch(...a)): Promise<FrontendRuntimeConfig> {
  const res = await fetchImpl(`${base.replace(/\/?$/, "/")}pso-runtime-config.json`, { cache: "no-store", credentials: "omit", headers: { accept: "application/json" } });
  if (!res.ok) throw new FeiStartError(`the runtime configuration answered HTTP ${res.status}`);
  const c = (await res.json()) as FrontendRuntimeConfig;
  if (c?.schema !== 1 || typeof c.fei !== "string" || typeof c.remotes !== "object" || c.remotes === null) throw new FeiStartError("the runtime configuration is not a PSO frontend configuration (schema 1)");
  return c;
}

export function createThemeController(app: string): ThemeController {
  const subs = new Set<() => void>();
  const stored = (): ThemePreference => { try { const v = localStorage.getItem(`pso:${app}:theme`); return v === "light" || v === "dark" ? v : "system"; } catch { return "system"; } };
  const mq = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : undefined;
  const effective = (): Theme => { const p = stored(); return p === "system" ? (mq?.matches ? "dark" : "light") : p; };
  let cur = effective();
  const apply = () => { cur = effective(); if (typeof document !== "undefined") { document.documentElement.dataset["theme"] = cur; document.documentElement.style.colorScheme = cur; } for (const s of [...subs]) s(); };
  mq?.addEventListener?.("change", apply);
  apply();
  return { get: () => cur, preference: stored, set: (t) => { try { if (t === "system") localStorage.removeItem(`pso:${app}:theme`); else localStorage.setItem(`pso:${app}:theme`, t); } catch { /* storage unavailable: the choice lasts for this page only */ } apply(); }, subscribe: (cb) => { subs.add(cb); return () => { subs.delete(cb); }; } };
}

const uuid = (): string => globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;

/**
 * Builds the runtime. Resolves to `undefined` when the browser is being sent to the identity provider to restore a session silently
 * (the page is about to be replaced); throws `FeiStartError` for a configuration the shell must refuse (the shell shows its crash page).
 */
export async function createFeiRuntime(o: CreateFeiRuntimeOptions): Promise<FeiRuntime | undefined> {
  const base = o.basePath;
  let fei = o.fei;
  const config = o.runtimeConfig ?? (await loadRuntimeConfig(base, o.fetch));
  if (config.fei !== fei.name) throw new FeiStartError(`the runtime configuration is for "${config.fei}", this application is "${fei.name}"`);
  if (!o.devBuild && config.mode === "development") throw new FeiStartError("a production build refuses a development runtime configuration");
  // the environment can run this shell without sign-in (`pso frontend:config --env <name> --auth none`): the shell is then public there.
  // Only an explicit runtime `auth: none` does this, and it changes the shell only: the orchestrator and services still enforce every protected route.
  if (fei.security.authentication === "jwt" && config.auth?.kind === "none") fei = { ...fei, security: { ...fei.security, authentication: "none", session: "none" } };
  const routes: ResolvedRoute[] = o.routes ? flattenRoutes({ routes: o.routes }, fei.name, "/", "ROUTES.pso.ts") : [];
  const own = routes.filter((r) => r.owner === fei.name);
  const isPublic = (pathname: string): boolean => isPublicRoute({ loginPath: fei.security.loginPath, microfrontends: fei.microfrontends }, own, pathname);
  const authCfg: AuthConfig = fei.security.authentication === "none" ? { kind: "none" } : (config.auth ?? { kind: "none" });
  if (authCfg.kind === "dev-token" && !o.allowDevToken) throw new FeiStartError("this build does not allow development-token sign-in. Configure an OIDC provider in the runtime configuration.");
  const origin = location.origin;
  const b0 = base.replace(/\/$/, "");
  const appPath = (p: string): string => (b0 && p.startsWith(b0) ? p.slice(b0.length) : p) || "/";
  const bc = typeof BroadcastChannel === "function" ? new BroadcastChannel(`pso-session:${fei.name}`) : undefined;
  const auth = createAuthManager({
    config: authCfg, app: fei.name, origin, basePath: base, devTokenAllowed: o.allowDevToken, persistDevToken: o.devBuild, storage: sessionStorage, sessionMarker: sessionStorage,
    ...(bc ? { broadcast: { post: (m: unknown) => bc.postMessage(m), onMessage: (cb: (m: unknown) => void) => { const h = (ev: MessageEvent) => cb(ev.data); bc.addEventListener("message", h); return () => bc.removeEventListener("message", h); } } } : {}),
  });
  // session restoration: after a reload the token (kept only in memory) is gone; if the provider still has a session for this browser it
  // issues a new code silently (prompt=none). Never on the callback route, and never on a public page (it needs no session).
  if (authCfg.kind === "oidc" && !location.pathname.endsWith("/auth/callback")) {
    const here = appPath(location.pathname);
    try { if (!isPublic(here) && await auth.restore(`${here}${location.search}`)) { auth.dispose(); bc?.close(); return undefined; } } catch { /* storage or navigation unavailable: the user signs in */ }
  }
  const apiBase = config.orchestrator.basePath;
  const api = createApiClient({ basePath: apiBase, origin, auth: auth.source });
  const wsBase = config.orchestrator.channelsPath ?? `${apiBase.replace(/\/$/, "")}/channels`;
  const channels = createChannelsManager({ url: wsBase, getToken: async () => (await auth.source.getAccessToken()) ?? "", reconnect: { minDelayMs: 500, maxDelayMs: 10_000, maxAttempts: 12 } });
  const federation = o.federation ?? (await import("@module-federation/enhanced/runtime")) as unknown as FederationRuntime;
  const loader = createRemoteLoader({ config, origin, federation, hostShared: {}, hostFramework: o.framework });
  const notifications = createNotificationStore();
  const events: TelemetryEvent[] = [];
  const telemetry = { events, log: (e: TelemetryEvent) => { events.push(e); if (events.length > 200) events.shift(); window.dispatchEvent(new CustomEvent("pso:telemetry", { detail: e })); } };
  const storedLocale = (): string | null => { try { return localStorage.getItem(`pso:${fei.name}:locale`); } catch { return null; } };
  const locale = (): string => { const v = storedLocale(); return v && (fei.locale.supported ?? [fei.locale.default]).includes(v) ? v : fei.locale.default; };
  const defaults = defaultMiddlewares({ auth, authentication: fei.security.authentication, loginPath: fei.security.loginPath, locale: fei.locale, telemetry: telemetry.log, getLocale: storedLocale });
  const chain: MiddlewareDefinition[] = fei.middlewares.map((n) => { const m = (BUILTIN_MIDDLEWARES as readonly string[]).includes(n) ? defaults[n] : o.customMiddlewares?.[n]; if (!m) throw new FeiStartError(`middleware "${n}" is declared in FEI.pso.ts but was not found`); return m; });
  const theme = createThemeController(fei.name);
  const values = { current: {} as Readonly<Record<string, unknown>> };
  const subs = new Set<() => void>();
  const emit = () => { for (const s of [...subs]) s(); };
  const unsubs = [auth.subscribe(emit), loader.subscribe(emit), theme.subscribe(emit), notifications.subscribe(emit)];
  // a new identity or refreshed permissions: the server re-authorizes every subscription
  let identity = auth.getState().user?.id;
  unsubs.push(auth.subscribe((s) => { if (s.status === "signed-out" || s.status === "expired") channels.close(); if (s.user?.id !== identity) { identity = s.user?.id; void channels.reauthenticate().catch(() => undefined); } }));

  const target = (loc: AppLocation): NavigationTarget => {
    const pathname = loc.pathname.length > 1 ? loc.pathname.replace(/\/+$/, "") : loc.pathname;
    const owner = ownerOf(fei.microfrontends.map((m) => ({ name: m.name, path: m.path })), pathname);
    const m = owner ? fei.microfrontends.find((x) => x.name === owner.name) : undefined;
    const ownMatch = matchRoute(own, pathname);
    const meta: Record<string, unknown> = { ...(ownMatch?.route.meta ?? {}), ...(isPublic(pathname) ? { public: true } : {}) };
    return { path: pathname, query: Object.fromEntries(new URLSearchParams(loc.search)), params: ownMatch?.params ?? {}, hash: loc.hash, ...(owner ? { owner: owner.name } : {}), scopes: [...new Set([...(m?.scopes ?? []), ...(ownMatch?.route.scopes ?? [])])], meta };
  };

  const rt: FeiRuntime = {
    fei, framework: o.framework, config, basePath: base, auth, api, channels, loader, notifications, theme, telemetry, routes, middlewares: chain, values,
    devTokenAllowed: o.allowDevToken && config.auth?.kind === "dev-token",
    authentication: fei.security.authentication,
    session: () => auth.getState(),
    locale, appPath, isPublic, target,
    async check(loc, c = {}) {
      const to = target(loc);
      try {
        const host = await runNavigation({ host: chain, to, ...(c.from ? { from: c.from } : {}), ...(c.signal ? { signal: c.signal } : {}), initial: { feiName: fei.name } });
        values.current = host.values;
        if (host.outcome.type !== "continue" || !to.owner) return host.outcome.type === "continue" ? { type: "continue" } : host.outcome;
        // microfrontend resolution: authorized, so the MEI may be loaded now
        const mod = await loader.load(to.owner, c.force ? { force: true } : {});
        let outcome: NavigationOutcome = host.outcome;
        const domainMws = (mod as MeiModuleExport & { middlewares?: MiddlewareDefinition[] }).middlewares;
        if (domainMws?.length) { const r = await runNavigation({ host: [], domain: { name: to.owner, middlewares: domainMws }, to, ...(c.signal ? { signal: c.signal } : {}), initial: host.values }); outcome = r.outcome; values.current = r.values; }
        return outcome.type === "continue" ? { type: "continue", owner: to.owner, module: mod } : outcome;
      } catch (e) {
        if ((e as Error).name === "NavigationCancelled") throw e;
        return { type: "error", error: e as Error, ...(to.owner ? { remote: to.owner } : {}) };
      }
    },
    context({ navigate, correlationId }) {
      return buildContext({
        session: auth.getState(), api, channels, notifications,
        navigate: (to, n) => { if (!isSafeRedirect(to)) throw new Error(`navigate("${to}") refused: only paths inside this application`); navigate(to, n); },
        locale: locale(), theme: theme.get(), correlationId: correlationId ?? uuid(), values: values.current,
      });
    },
    navItems() {
      const have = new Set(auth.getState().scopes); const l = locale();
      return fei.microfrontends.filter((m) => m.nav !== false && (m.scopes ?? []).every((x) => have.has(x))).map((m) => ({ name: m.name, path: m.path, title: resolveText(m.title, l) ?? m.name.replace(/^mei-/, "").replace(/^./, (c) => c.toUpperCase()), ...(m.icon ? { icon: m.icon } : {}), enabled: true, status: loader.status(m.name).state }));
    },
    breadcrumbs(pathname) {
      const known: Array<{ path: string; title?: string | Record<string, string> }> = [...routes.map((r) => ({ path: r.path, ...(r.title !== undefined ? { title: r.title } : {}) })), ...fei.microfrontends.map((m) => ({ path: m.path, ...(m.title !== undefined ? { title: m.title } : {}) }))];
      for (const m of fei.microfrontends) for (const r of loader.status(m.name).routes ?? []) known.push(r);
      return breadcrumbsFor(known, pathname, locale());
    },
    async completeSignIn(search) { return safeReturnTo(await auth.handleCallback(search)); },
    onSignedOut(cb, current) {
      return auth.subscribe((s) => {
        if (s.status !== "expired" && s.status !== "signed-out") return;
        const here = current();
        if (fei.security.authentication !== "jwt" || isPublic(here.split(/[?#]/)[0]!)) { cb(undefined); return; }
        cb(`${fei.security.loginPath}?returnTo=${encodeURIComponent(here)}`);
      });
    },
    subscribe(cb) { subs.add(cb); return () => { subs.delete(cb); }; },
    dispose() { for (const u of unsubs) u(); auth.dispose(); channels.close(); bc?.close(); subs.clear(); },
  };
  for (const m of fei.microfrontends) if (m.loading === "eager") void loader.prefetch(m.name);
  return rt;
}
