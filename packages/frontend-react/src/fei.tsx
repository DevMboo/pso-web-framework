import { Component, StrictMode, Suspense, createContext, lazy, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { ownerOf, type MiddlewareDefinition, type PsoContext } from "@pso/frontend";
import {
  createFeiRuntime, createMeiOutlet, loadRuntimeConfig, type AuthConfig, type AuthManager, type ChannelsManager, type FeiRuntime, type FeiRuntimeDefinition,
  type GateResult, type NavItem, type OutletState, type RemoteLoadError, type RemoteStatus, type SessionState, type TelemetryEvent,
} from "@pso/frontend-client";
import { PsoReactContext, useNotificationQueue } from "./context.tsx";
import { MeiBoundary, renderRoutes, type MeiModule, type MeiRouteNode } from "./mei.tsx";

declare const __PSO_DEV__: boolean | undefined;
declare const __PSO_ALLOW_DEV_TOKEN__: boolean | undefined;
declare const __PSO_BASE_PATH__: string | undefined;
const IS_DEV = typeof __PSO_DEV__ !== "undefined" && __PSO_DEV__;
const ALLOW_DEV_TOKEN = IS_DEV || (typeof __PSO_ALLOW_DEV_TOKEN__ !== "undefined" && __PSO_ALLOW_DEV_TOKEN__);

export type { FeiRuntimeDefinition, NavItem };
export { loadRuntimeConfig };

export interface ShellPages {
  Login: ComponentType;
  Forbidden: ComponentType<{ reason: string }>;
  NotFound: ComponentType;
  /** shown when a MEI cannot be loaded; `retry` tries again (bounded by the loader) */
  RemoteUnavailable: ComponentType<{ name: string; error: RemoteLoadError | Error; retry(): void }>;
  Loading: ComponentType<{ label?: string }>;
  /** unexpected error of the shell itself */
  Crash: ComponentType<{ error: Error; reset(): void }>;
}
export interface StartFeiOptions {
  fei: FeiRuntimeDefinition;
  customMiddlewares?: Record<string, MiddlewareDefinition>;
  feiRoutes?: MeiRouteNode[];
  /** the global layout: header, sidebar, notifications. It receives the current page as `children` */
  Shell: ComponentType<{ children?: ReactNode }>;
  /**
   * The layout of PUBLIC routes (see `microfrontends[].public` and `FrontendRoute.public`): shown instead of `Shell`, so a visitor with no session never sees the signed-in navigation or
   * user information. Default: no layout at all (the page alone).
   */
  PublicShell?: ComponentType<{ children?: ReactNode }>;
  pages: ShellPages;
  mount?: HTMLElement;
  /** loaded from `${base}pso-runtime-config.json` when omitted */
  runtimeConfig?: import("@pso/frontend").FrontendRuntimeConfig;
  federation?: import("@pso/frontend-client").FederationRuntime;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// the FEI's own context (what the shell and its hooks use; a MEI only ever sees PsoContext)

interface FeiState { rt: FeiRuntime; pages: ShellPages }
const FeiCtx = createContext<FeiState | null>(null);
const useFeiState = (): FeiState => { const s = useContext(FeiCtx); if (!s) throw new Error("this hook belongs to the FEI shell"); return s; };
const useRuntime = (): FeiRuntime => useFeiState().rt;

export function useSession(): SessionState {
  const { auth } = useRuntime();
  return useSyncExternalStore(auth.subscribe, auth.getState, auth.getState);
}
export function useAuth(): Pick<AuthManager, "signIn" | "signInWithToken" | "signOut" | "handleCallback"> & { devTokenAllowed: boolean; kind: AuthConfig["kind"] } {
  const rt = useRuntime();
  return { signIn: rt.auth.signIn, signInWithToken: rt.auth.signInWithToken, signOut: rt.auth.signOut, handleCallback: rt.auth.handleCallback, devTokenAllowed: rt.devTokenAllowed, kind: (rt.config.auth?.kind ?? "none") };
}
export function useFei(): { name: string; locale: string; loginPath: string; microfrontends: FeiRuntimeDefinition["microfrontends"]; /** "none" when this shell runs without sign-in (declared in FEI.pso.ts, or switched off for this environment by the runtime configuration) */ authentication: "jwt" | "none"; devTokenBuild: boolean; devBuild: boolean } {
  const rt = useRuntime();
  return { name: rt.fei.name, locale: rt.fei.locale.default, loginPath: rt.fei.security.loginPath, authentication: rt.authentication, microfrontends: rt.fei.microfrontends, devTokenBuild: ALLOW_DEV_TOKEN && !IS_DEV, devBuild: IS_DEV };
}
/** Navigation entries the current session may open (UX filtering: the orchestrator enforces access to data). */
export function useNavItems(): NavItem[] {
  const rt = useRuntime(); useSession();
  useSyncExternalStore(rt.loader.subscribe, () => rt.fei.microfrontends.map((m) => rt.loader.status(m.name).state).join());
  return rt.navItems();
}
export function useLocale(): string { const rt = useRuntime(); const [l] = useState(() => rt.locale()); return l; }
export function useTheme(): { theme: "light" | "dark"; preference: "light" | "dark" | "system"; setTheme(t: "light" | "dark" | "system"): void } {
  const { theme } = useRuntime();
  const t = useSyncExternalStore(theme.subscribe, theme.get, theme.get);
  return { theme: t, preference: theme.preference(), setTheme: theme.set };
}
export function useNotifications() { return useNotificationQueue(useRuntime().notifications); }
export function useConnectionState(): ChannelsManager["state"] {
  const { channels } = useRuntime();
  return useSyncExternalStore(channels.onStateChange, () => channels.state, () => channels.state);
}
export function usePrefetch(): (name: string) => void {
  const rt = useRuntime(); const session = useSession();
  return useCallback((name: string) => {
    const m = rt.fei.microfrontends.find((x) => x.name === name);
    if (!m || !(m.scopes ?? []).every((x) => session.scopes.includes(x))) return; // never prefetch what the user cannot open
    void rt.loader.prefetch(name);
  }, [rt, session.scopes]);
}
export function useTelemetry(): readonly TelemetryEvent[] { return useRuntime().telemetry.events; }
export function useBreadcrumbs(): Array<{ path: string; title: string }> {
  const rt = useRuntime(); const loc = useLocation();
  useSyncExternalStore(rt.loader.subscribe, () => rt.fei.microfrontends.map((m) => rt.loader.status(m.name).version ?? "").join());
  return rt.breadcrumbs(loc.pathname);
}
export function useRemoteStatus(name: string): RemoteStatus {
  const { loader } = useRuntime();
  useSyncExternalStore(loader.subscribe, () => loader.status(name).state + (loader.status(name).error?.message ?? ""));
  return loader.status(name);
}
/** True while the current route is public. A public page can use it to adapt (for example to hide a link that needs a session). */
export function useIsPublicRoute(): boolean {
  const rt = useRuntime(); const loc = useLocation();
  return rt.isPublic(loc.pathname);
}

// ---------------------------------------------------------------------------------------------------------------------------------
// navigation gate

type GateState = { key: string; result: GateResult };

const Bare = ({ children }: { children?: ReactNode }) => <>{children}</>;
function Frame({ Shell, PublicShell, children }: { Shell: StartFeiOptions["Shell"]; PublicShell: StartFeiOptions["PublicShell"]; children?: ReactNode }) {
  const pub = useIsPublicRoute();
  const Layout = pub ? (PublicShell ?? Bare) : Shell;
  return <Layout>{children}</Layout>;
}

function NavigationGate({ children }: { children: ReactNode }) {
  const { rt, pages } = useFeiState();
  const loc = useLocation();
  const session = useSession();
  const [state, setState] = useState<GateState | null>(null);
  const prev = useRef<string | undefined>(undefined);
  const key = `${loc.pathname}${loc.search}|${session.status}|${session.scopes.join(",")}`;
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const ctl = new AbortController();
    void (async () => {
      try {
        const result = await rt.check(loc, { ...(prev.current ? { from: prev.current } : {}), signal: ctl.signal, force: attempt > 0 });
        if (!ctl.signal.aborted) { prev.current = loc.pathname; setState({ key: `${key}|${attempt}`, result }); }
      } catch (e) { if ((e as Error).name !== "NavigationCancelled" && !ctl.signal.aborted) setState({ key: `${key}|${attempt}`, result: { type: "error", error: e as Error } }); }
    })();
    return () => ctl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt]);

  if (!state) return <pages.Loading label="Checking access" />;
  if (state.key !== `${key}|${attempt}`) {
    // re-checking a location of the microfrontend already shown: it stays mounted (its state survives in-MEI navigation); anything else waits
    const owner = ownerOf(rt.fei.microfrontends.map((m) => ({ name: m.name, path: m.path })), loc.pathname)?.name;
    if (!(state.result.type === "continue" && owner && state.result.owner === owner)) return <pages.Loading label="Checking access" />;
  }
  const o = state.result;
  if (o.type === "error") {
    if (o.remote) return <pages.RemoteUnavailable name={o.remote} error={o.error} retry={() => setAttempt((n) => n + 1)} />;
    return <pages.Crash error={o.error} reset={() => setAttempt((n) => n + 1)} />;
  }
  if (o.type === "redirect") return <Navigate to={o.to} replace />;
  if (o.type === "denied") return o.status === 404 ? <pages.NotFound /> : <pages.Forbidden reason={o.reason} />;
  return <>{children}</>;
}

/** A MEI of another framework (or any MEI exposing only the lifecycle): mounted into its own element through the framework-neutral contract. */
function LifecycleMei({ name }: { name: string }) {
  const { rt, pages } = useFeiState();
  const ctx = useContext(PsoReactContext);
  const loc = useLocation();
  const navigate = useNavigate();
  const ref = useRef<HTMLDivElement>(null);
  const [st, setSt] = useState<OutletState>({ state: "loading" });
  const latest = useRef({ ctx, loc, navigate });
  latest.current = { ctx, loc, navigate };
  const outlet = useRef<ReturnType<typeof createMeiOutlet> | null>(null);
  const mountPath = rt.fei.microfrontends.find((m) => m.name === name)?.path ?? "/";
  useEffect(() => {
    const o = createMeiOutlet({
      name, loader: rt.loader, element: ref.current!, onState: setSt,
      props: () => ({ context: latest.current.ctx!, mountPath, basePath: rt.basePath, location: { pathname: latest.current.loc.pathname, search: latest.current.loc.search, hash: latest.current.loc.hash }, navigate: (to, n) => latest.current.ctx!.navigate(to, n) }),
    });
    outlet.current = o;
    return () => { outlet.current = null; void o.destroy(); };
  }, [rt, name, mountPath]);
  useEffect(() => { outlet.current?.refresh(); }, [ctx, loc.pathname, loc.search, loc.hash]);
  return (
    <>
      {st.state === "loading" ? <pages.Loading label={`Loading ${name}`} /> : null}
      {st.state === "failed" ? <pages.RemoteUnavailable name={name} error={st.error} retry={() => outlet.current?.retry()} /> : null}
      <div ref={ref} data-pso-outlet={name} hidden={st.state === "failed"} />
    </>
  );
}

export function MeiOutlet({ name }: { name: string }) {
  const { rt, pages } = useFeiState();
  const [mod, setMod] = useState<MeiModule | null>(null);
  const [err, setErr] = useState<Error | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    rt.loader.load(name, n ? { force: true } : {}).then((m) => { if (live) { setErr(null); setMod(m as MeiModule); } }, (e: Error) => { if (live) setErr(e); });
    return () => { live = false; };
  }, [rt, name, n]);
  if (err) return <pages.RemoteUnavailable name={name} error={err} retry={() => setN((x) => x + 1)} />;
  if (!mod) return <pages.Loading label={`Loading ${name}`} />;
  // a React MEI is rendered in the shell's own tree (shared React, one context); every other framework through its own mount lifecycle
  if ((mod.framework ?? "react") !== "react" || !mod.Root) return <LifecycleMei name={name} />;
  const Root = mod.Root as ComponentType;
  return <MeiBoundary name={name} fallback={(e, reset) => <pages.RemoteUnavailable name={name} error={e} retry={() => { reset(); setN((x) => x + 1); }} />}><Root /></MeiBoundary>;
}

function AuthCallback() {
  const { rt, pages } = useFeiState(); const nav = useNavigate(); const [err, setErr] = useState<string | null>(null);
  const done = useRef(false);
  // The query string is captured when the page mounts: the effect can run again after the router has already moved on (its `navigate`
  // changes with the location), and a later run must neither read another URL nor redeem the single-use code a second time.
  const search = useRef(globalThis.location.search);
  useEffect(() => {
    if (done.current) return; done.current = true; // React StrictMode runs effects twice; the code may be redeemed once
    if (!globalThis.location.pathname.endsWith("/auth/callback")) return; // not the callback URL (any more): nothing to redeem
    rt.completeSignIn(search.current).then((to) => nav(to, { replace: true }), (e: Error) => setErr(e.message));
  }, [rt, nav]);
  if (err) return <div role="alert" data-pso="auth-error"><h1>Sign-in failed</h1><p>{err}</p><a href={rt.fei.security.loginPath}>Try again</a></div>;
  return <pages.Loading label="Signing in" />;
}

class ShellBoundary extends Component<{ page: ComponentType<{ error: Error; reset(): void }>; children?: ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  override render() { const P = this.props.page; return this.state.error ? <P error={this.state.error} reset={() => this.setState({ error: null })} /> : this.props.children; }
}

function ContextBridge({ children }: { children: ReactNode }) {
  const rt = useRuntime(); const session = useSession(); const navigate = useNavigate(); const { theme } = useTheme();
  const loc = useLocation();
  const cid = useMemo(() => globalThis.crypto?.randomUUID?.() ?? String(Date.now()), [loc.key]);
  const value: PsoContext = useMemo(() => rt.context({ navigate: (to, o) => { void navigate(to, { replace: o?.replace ?? false }); }, correlationId: cid }), [session, rt, navigate, theme, cid]); // eslint-disable-line react-hooks/exhaustive-deps
  return <PsoReactContext.Provider value={value}>{children}</PsoReactContext.Provider>;
}

function SignOutOnExpiry() {
  const rt = useRuntime(); const nav = useNavigate(); const loc = useLocation();
  const here = useRef(""); here.current = loc.pathname + loc.search;
  useEffect(() => rt.onSignedOut((to) => { if (to) nav(to, { replace: true }); }, () => here.current), [rt, nav]);
  return null;
}

function FeiApp({ s, Shell, PublicShell, feiRoutes }: { s: FeiState; Shell: StartFeiOptions["Shell"]; PublicShell: StartFeiOptions["PublicShell"]; feiRoutes: MeiRouteNode[] }) {
  const { rt, pages } = s;
  // when the sign-in page is served by a public microfrontend the shell does not register its own page at that address (the microfrontend renders it)
  const loginInMei = !!ownerOf(rt.fei.microfrontends.map((m) => ({ name: m.name, path: m.path })), rt.fei.security.loginPath);
  // built once: lazy components created during a render would remount the page every time
  const ownElements = useMemo(() => renderRoutes(feiRoutes, <pages.Loading />), []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <FeiCtx.Provider value={s}>
      <BrowserRouter basename={rt.basePath.replace(/\/$/, "") || undefined}>
        <ShellBoundary page={pages.Crash}>
          <ContextBridge>
            <SignOutOnExpiry />
            <Frame Shell={Shell} PublicShell={PublicShell}>
              <NavigationGate>
                <Suspense fallback={<pages.Loading />}>
                  <Routes>
                    {loginInMei ? null : <Route path={rt.fei.security.loginPath} element={<pages.Login />} />}
                    <Route path="/auth/callback" element={<AuthCallback />} />
                    <Route path="/forbidden" element={<pages.Forbidden reason="You do not have access to this area." />} />
                    {ownElements}
                    {rt.fei.microfrontends.map((m) => <Route key={m.name} path={`${m.path}/*`} element={<MeiOutlet name={m.name} />} />)}
                    <Route path="*" element={<pages.NotFound />} />
                  </Routes>
                </Suspense>
              </NavigationGate>
            </Frame>
          </ContextBridge>
        </ShellBoundary>
      </BrowserRouter>
    </FeiCtx.Provider>
  );
}

/** Builds and renders the application. `src/main.tsx` is just this call. */
export async function startFei(o: StartFeiOptions): Promise<{ unmount(): void }> {
  const base = (typeof __PSO_BASE_PATH__ !== "undefined" ? __PSO_BASE_PATH__ : "/");
  const container = o.mount ?? document.getElementById("root")!;
  const root = createRoot(container);
  let rt: FeiRuntime | undefined;
  try {
    rt = await createFeiRuntime({
      fei: o.fei, framework: "react", ...(o.customMiddlewares ? { customMiddlewares: o.customMiddlewares } : {}), routes: toDecl(o.feiRoutes ?? []), basePath: base,
      ...(o.runtimeConfig ? { runtimeConfig: o.runtimeConfig } : {}), ...(o.federation ? { federation: o.federation } : {}), devBuild: IS_DEV, allowDevToken: ALLOW_DEV_TOKEN,
    });
  } catch (e) { root.render(<o.pages.Crash error={e as Error} reset={() => location.reload()} />); throw e; }
  if (!rt) return { unmount() { root.unmount(); } }; // the browser is on its way to the identity provider
  const state: FeiState = { rt, pages: o.pages };
  root.render(<StrictMode><FeiApp s={state} Shell={o.Shell} PublicShell={o.PublicShell} feiRoutes={o.feiRoutes ?? []} /></StrictMode>);
  return { unmount() { root.unmount(); rt.dispose(); } };
}

const toDecl = (rs: MeiRouteNode[]): import("@pso/frontend").FrontendRoute[] => rs.map((r) => ({ path: r.path, ...(r.redirect ? { redirect: r.redirect } : {}), ...(r.load ? { page: "./page" } : {}), ...(r.title !== undefined ? { title: r.title } : {}), ...(r.scopes ? { scopes: r.scopes } : {}), ...(r.meta ? { meta: r.meta as Record<string, string | number | boolean> } : {}), ...(r.children ? { children: toDecl(r.children) } : {}) }));
export { lazy };
