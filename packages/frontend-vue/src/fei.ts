import {
  computed, createApp, defineComponent, h, inject, onBeforeUnmount, onMounted, provide, ref, shallowRef, watch, type Component, type ComputedRef, type InjectionKey, type Ref, type ShallowRef,
} from "vue";
import { RouterView, createRouter, createWebHistory, useRoute, useRouter, type RouteRecordRaw } from "vue-router";
import { ownerOf, type FrontendRoute, type FrontendRuntimeConfig, type MiddlewareDefinition, type PsoContext } from "@pso/frontend";
import {
  createFeiRuntime, createMeiOutlet, type FeiRuntime, type FeiRuntimeDefinition, type FederationRuntime, type GateResult, type NavItem, type Notification, type OutletState,
  type RemoteStatus, type SessionState, type ThemePreference,
} from "@pso/frontend-client";
import { PSO_CONTEXT } from "./mei.ts";

declare const __PSO_DEV__: boolean | undefined;
declare const __PSO_ALLOW_DEV_TOKEN__: boolean | undefined;
declare const __PSO_BASE_PATH__: string | undefined;
const IS_DEV = typeof __PSO_DEV__ !== "undefined" && __PSO_DEV__;
const ALLOW_DEV_TOKEN = IS_DEV || (typeof __PSO_ALLOW_DEV_TOKEN__ !== "undefined" && __PSO_ALLOW_DEV_TOKEN__);

/** A route of the shell itself: the generated table of ROUTES.pso.ts (`load` is the page component, imported lazily). */
export interface FeiRouteRecord { path: string; load?: () => Promise<{ default: Component }>; redirect?: string; title?: string | Record<string, string>; scopes?: string[]; public?: boolean; meta?: Record<string, string | number | boolean>; children?: FeiRouteRecord[] }

export interface ShellPages {
  Login: Component;
  /** prop: reason */
  Forbidden: Component;
  NotFound: Component;
  /** props: name, error, retry() */
  RemoteUnavailable: Component;
  /** prop: label */
  Loading: Component;
  /** props: error, reset() */
  Crash: Component;
}
export interface StartFeiOptions {
  fei: FeiRuntimeDefinition;
  customMiddlewares?: Record<string, MiddlewareDefinition>;
  feiRoutes?: FeiRouteRecord[];
  /** the layout of signed-in pages (header, navigation...); the page is its default slot */
  Shell: Component;
  /** the layout of public pages (default: none) */
  PublicShell?: Component;
  pages: ShellPages;
  mount?: HTMLElement;
  runtimeConfig?: FrontendRuntimeConfig;
  federation?: FederationRuntime;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// what the shell's own components use (a MEI sees only PsoContext)

interface FeiState { rt: FeiRuntime; pages: ShellPages; session: ShallowRef<SessionState>; tick: Ref<number> }
const FEI: InjectionKey<FeiState> = Symbol("pso-fei");
const useState = (): FeiState => { const s = inject(FEI, null); if (!s) throw new Error("this composable belongs to the FEI shell"); return s; };

export const useSession = (): Readonly<ShallowRef<SessionState>> => useState().session;
export function useAuth() {
  const { rt } = useState();
  return { signIn: rt.auth.signIn, signInWithToken: rt.auth.signInWithToken, signOut: rt.auth.signOut, devTokenAllowed: rt.devTokenAllowed, kind: rt.config.auth?.kind ?? "none" };
}
export function useFei() {
  const { rt } = useState();
  return { name: rt.fei.name, locale: rt.locale(), loginPath: rt.fei.security.loginPath, authentication: rt.authentication, microfrontends: rt.fei.microfrontends, devTokenBuild: ALLOW_DEV_TOKEN && !IS_DEV, devBuild: IS_DEV };
}
export function useNavItems(): ComputedRef<NavItem[]> { const s = useState(); return computed(() => { void s.tick.value; void s.session.value; return s.rt.navItems(); }); }
export function useTheme(): { theme: ComputedRef<"light" | "dark">; preference: ComputedRef<ThemePreference>; setTheme(t: ThemePreference): void } {
  const s = useState();
  return { theme: computed(() => { void s.tick.value; return s.rt.theme.get(); }), preference: computed(() => { void s.tick.value; return s.rt.theme.preference(); }), setTheme: s.rt.theme.set };
}
export function useNotifications(): { items: ComputedRef<readonly Notification[]>; dismiss(id: number): void } {
  const s = useState();
  return { items: computed(() => { void s.tick.value; return s.rt.notifications.snapshot(); }), dismiss: s.rt.notifications.dismiss };
}
export function useRemoteStatus(name: string): ComputedRef<RemoteStatus> { const s = useState(); return computed(() => { void s.tick.value; return s.rt.loader.status(name); }); }
export function useIsPublicRoute(): ComputedRef<boolean> { const s = useState(); const route = useRoute(); return computed(() => s.rt.isPublic(route.path)); }
export function useBreadcrumbs(): ComputedRef<Array<{ path: string; title: string }>> { const s = useState(); const route = useRoute(); return computed(() => { void s.tick.value; return s.rt.breadcrumbs(route.path); }); }
export function useConnectionState(): Ref<string> {
  const { rt } = useState(); const st = ref<string>(rt.channels.state);
  const off = rt.channels.onStateChange((x) => { st.value = x; }); onBeforeUnmount(off);
  return st;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// components

/** The microfrontend mounted at the current route, whatever its framework, through the framework-neutral lifecycle. */
export const MeiOutlet = defineComponent({
  name: "PsoMeiOutlet",
  props: { name: { type: String, required: true } },
  setup(props) {
    const s = useState(); const route = useRoute(); const router = useRouter();
    const ctx = inject(PSO_CONTEXT)!;
    const el = ref<HTMLElement | null>(null);
    const st = shallowRef<OutletState>({ state: "loading" });
    const mountPath = s.rt.fei.microfrontends.find((m) => m.name === props.name)?.path ?? "/";
    let outlet: ReturnType<typeof createMeiOutlet> | undefined;
    onMounted(() => {
      outlet = createMeiOutlet({
        name: props.name, loader: s.rt.loader, element: el.value!, onState: (x) => { st.value = x; },
        props: () => ({ context: ctx.value, mountPath, basePath: s.rt.basePath, location: { pathname: route.path, search: route.fullPath.includes("?") ? `?${route.fullPath.split("?")[1]!.split("#")[0]}` : "", hash: route.hash }, navigate: (to, o) => ctx.value.navigate(to, o) }),
      });
    });
    watch(() => [route.fullPath, ctx.value] as const, () => outlet?.refresh());
    onBeforeUnmount(() => { void outlet?.destroy(); });
    return () => [
      st.value.state === "loading" ? h(s.pages.Loading, { label: `Loading ${props.name}` }) : null,
      st.value.state === "failed" ? h(s.pages.RemoteUnavailable, { name: props.name, error: st.value.error, retry: () => outlet?.retry() }) : null,
      h("div", { ref: el, "data-pso-outlet": props.name, hidden: st.value.state === "failed" }),
    ];
  },
});

const AuthCallback = defineComponent({
  name: "PsoAuthCallback",
  setup() {
    const s = useState(); const router = useRouter(); const err = ref<string | null>(null);
    const search = globalThis.location.search;
    onMounted(() => {
      if (!globalThis.location.pathname.endsWith("/auth/callback")) return;
      s.rt.completeSignIn(search).then((to) => router.replace(to), (e: Error) => { err.value = e.message; });
    });
    return () => err.value ? h("div", { role: "alert", "data-pso": "auth-error" }, [h("h1", "Sign-in failed"), h("p", err.value), h("a", { href: s.rt.fei.security.loginPath }, "Try again")]) : h(s.pages.Loading, { label: "Signing in" });
  },
});

/** Runs the navigation pipeline for every location and shows the page only once it may be shown. */
const Gate = defineComponent({
  name: "PsoNavigationGate",
  setup(_, { slots }) {
    const s = useState(); const route = useRoute(); const router = useRouter();
    const state = shallowRef<{ key: string; result: GateResult } | null>(null);
    const attempt = ref(0);
    let prev: string | undefined; let ctl: AbortController | undefined;
    const key = computed(() => `${route.path}${route.fullPath.includes("?") ? "?" + route.fullPath.split("?")[1] : ""}|${s.session.value.status}|${s.session.value.scopes.join(",")}|${attempt.value}`);
    watch(key, (k) => {
      ctl?.abort(); const c = new AbortController(); ctl = c;
      const loc = { pathname: route.path, search: route.fullPath.includes("?") ? `?${route.fullPath.split("?")[1]!.split("#")[0]}` : "", hash: route.hash };
      s.rt.check(loc, { ...(prev ? { from: prev } : {}), signal: c.signal, force: attempt.value > 0 }).then((result) => {
        if (c.signal.aborted) return;
        prev = loc.pathname; state.value = { key: k, result };
        if (result.type === "redirect") void router.replace(result.to);
      }, (e: Error) => { if (e.name !== "NavigationCancelled" && !c.signal.aborted) state.value = { key: k, result: { type: "error", error: e } }; });
    }, { immediate: true });
    onBeforeUnmount(() => ctl?.abort());
    return () => {
      const st = state.value;
      if (!st) return h(s.pages.Loading, { label: "Checking access" });
      if (st.key !== key.value) {
        const owner = ownerOf(s.rt.fei.microfrontends.map((m) => ({ name: m.name, path: m.path })), route.path)?.name;
        if (!(st.result.type === "continue" && owner && st.result.owner === owner)) return h(s.pages.Loading, { label: "Checking access" });
      }
      const o = st.result;
      if (o.type === "error") return o.remote ? h(s.pages.RemoteUnavailable, { name: o.remote, error: o.error, retry: () => { attempt.value++; } }) : h(s.pages.Crash, { error: o.error, reset: () => { attempt.value++; } });
      if (o.type === "redirect") return h(s.pages.Loading);
      if (o.type === "denied") return o.status === 404 ? h(s.pages.NotFound) : h(s.pages.Forbidden, { reason: o.reason });
      return slots["default"]?.();
    };
  },
});

function ownRoutes(rs: readonly FeiRouteRecord[]): RouteRecordRaw[] {
  return rs.map((r): RouteRecordRaw => r.redirect ? { path: r.path, redirect: r.redirect } : ({ path: r.path, component: r.load ?? defineComponent({ render: () => h(RouterView) }), ...(r.children?.length ? { children: ownRoutes(r.children).map((c) => ({ ...c, path: c.path.replace(/^\/+/, "") })) } : {}) } as RouteRecordRaw));
}
const toDecl = (rs: readonly FeiRouteRecord[]): FrontendRoute[] => rs.map((r) => ({ path: r.path, ...(r.redirect ? { redirect: r.redirect } : {}), ...(r.load ? { page: "./page" } : {}), ...(r.title !== undefined ? { title: r.title } : {}), ...(r.scopes ? { scopes: r.scopes } : {}), ...(r.public ? { public: true } : {}), ...(r.meta ? { meta: r.meta } : {}), ...(r.children ? { children: toDecl(r.children) } : {}) }));

/** Builds and renders a Vue application shell. `src/main.ts` is just this call. */
export async function startFei(o: StartFeiOptions): Promise<{ unmount(): void }> {
  const base = typeof __PSO_BASE_PATH__ !== "undefined" ? __PSO_BASE_PATH__ : "/";
  const container = o.mount ?? document.getElementById("root")!;
  const crash = (e: Error) => { createApp({ render: () => h(o.pages.Crash, { error: e, reset: () => location.reload() }) }).mount(container); };
  let rt: FeiRuntime | undefined;
  try {
    rt = await createFeiRuntime({ fei: o.fei, framework: "vue", ...(o.customMiddlewares ? { customMiddlewares: o.customMiddlewares } : {}), routes: toDecl(o.feiRoutes ?? []), basePath: base, ...(o.runtimeConfig ? { runtimeConfig: o.runtimeConfig } : {}), ...(o.federation ? { federation: o.federation } : {}), devBuild: IS_DEV, allowDevToken: ALLOW_DEV_TOKEN });
  } catch (e) { crash(e as Error); throw e; }
  if (!rt) return { unmount() { /* on the way to the identity provider */ } };
  const runtime = rt;
  const loginInMei = !!ownerOf(runtime.fei.microfrontends.map((m) => ({ name: m.name, path: m.path })), runtime.fei.security.loginPath);
  const router = createRouter({
    history: createWebHistory(base),
    routes: [
      ...(loginInMei ? [] : [{ path: runtime.fei.security.loginPath, component: o.pages.Login }]),
      { path: "/auth/callback", component: AuthCallback },
      { path: "/forbidden", component: o.pages.Forbidden, props: { reason: "You do not have access to this area." } },
      ...ownRoutes(o.feiRoutes ?? []),
      ...runtime.fei.microfrontends.map((m): RouteRecordRaw => ({ path: `${m.path}/:psoRest(.*)*`, component: MeiOutlet, props: { name: m.name } })),
      { path: "/:pathMatch(.*)*", component: o.pages.NotFound },
    ],
  });
  const session = shallowRef(runtime.session());
  const tick = ref(0);
  const offs = [runtime.subscribe(() => { session.value = runtime.session(); tick.value++; })];
  const Root = defineComponent({
    name: "PsoFei",
    setup() {
      const state: FeiState = { rt: runtime, pages: o.pages, session, tick };
      provide(FEI, state);
      const route = useRoute(); const r = useRouter();
      const cid = computed(() => { void route.fullPath; return globalThis.crypto?.randomUUID?.() ?? String(Date.now()); });
      const ctx = computed<PsoContext>(() => { void session.value; void tick.value; return runtime.context({ navigate: (to, n) => { void (n?.replace ? r.replace(to) : r.push(to)); }, correlationId: cid.value }); });
      provide(PSO_CONTEXT, ctx as unknown as ShallowRef<PsoContext>);
      const off = runtime.onSignedOut((to) => { if (to) void r.replace(to); }, () => route.fullPath);
      onBeforeUnmount(off);
      const pub = computed(() => runtime.isPublic(route.path));
      return () => {
        const Layout = pub.value ? o.PublicShell : o.Shell;
        const page = h(Gate, null, { default: () => h(RouterView) });
        return Layout ? h(Layout, null, { default: () => page }) : page;
      };
    },
  });
  const app = createApp(Root);
  app.config.errorHandler = (err) => { console.error(err); };
  app.use(router);
  // the first navigation resolves the real location: until then the router is at its start location ("/"), which the gate must never evaluate
  await router.isReady();
  app.mount(container);
  return { unmount() { app.unmount(); for (const f of offs) f(); runtime.dispose(); } };
}
