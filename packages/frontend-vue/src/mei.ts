import { createApp, defineAsyncComponent, defineComponent, h, inject, provide, shallowRef, watchEffect, type App, type Component, type InjectionKey, type ShallowRef } from "vue";
import { RouterView, createRouter, type RouteRecordRaw, type RouterHistory } from "vue-router";
import { resolveText, type MeiLocation, type MeiModuleExport, type MeiMountHandle, type MeiMountProps, type MiddlewareDefinition, type PsoContext } from "@pso/frontend";

/** One node of the route table the framework generates from ROUTES.pso.ts (paths relative to the MEI's mount path). */
export interface MeiRouteRecord {
  path: string;
  load?: () => Promise<{ default: Component }>;
  layout?: () => Promise<{ default: Component }>;
  redirect?: string;
  title?: string | Record<string, string>;
  scopes?: string[];
  meta?: Record<string, unknown>;
  children?: MeiRouteRecord[];
}

/** The shared application context, provided by the host to every component of a Vue MEI (and of a Vue shell). */
export const PSO_CONTEXT: InjectionKey<Readonly<ShallowRef<PsoContext>>> = Symbol.for("@pso/frontend-vue/context") as InjectionKey<Readonly<ShallowRef<PsoContext>>>;

/** The context of the host, as a reactive reference: `const ctx = usePsoContext(); ctx.value.api.get("/customers")`. */
export function usePsoContext(): Readonly<ShallowRef<PsoContext>> {
  const c = inject(PSO_CONTEXT, null);
  if (!c) throw new Error("usePsoContext: no PSO host. A MEI runs inside its FEI, or inside the standalone development host (pso frontend:dev --standalone).");
  return c;
}

/** The path the host mounted this MEI at (`/customers`); links inside the MEI are built from it with `useMeiLink()`. */
export const PSO_MOUNT_PATH: InjectionKey<string> = Symbol.for("@pso/frontend-vue/mount-path") as InjectionKey<string>;
/** Builds in-MEI links whatever path the host mounts the MEI at: `link("/42")` is `/customers/42` when mounted at `/customers`. */
export function useMeiLink(): (relative: string) => string {
  const base = (inject(PSO_MOUNT_PATH, "") || "").replace(/\/$/, "");
  return (rel) => `${base}${rel.startsWith("/") ? rel : `/${rel}`}`.replace(/\/$/, "") || "/";
}

const full = (l: MeiLocation): string => `${l.pathname}${l.search}${l.hash}`;

/**
 * A vue-router history that follows the host: the host owns the browser history, so `push`/`replace` ask the host to navigate and the
 * router learns about every location change (back button, navigation by the shell or by another microfrontend) through `sync`.
 */
export function createHostHistory(props: () => Pick<MeiMountProps, "location" | "navigate" | "basePath">): { history: RouterHistory; sync(next: MeiLocation): void } {
  let loc = full(props().location);
  const listeners = new Set<Parameters<RouterHistory["listen"]>[0]>();
  const history: RouterHistory = {
    base: "",
    get location() { return loc; },
    state: {},
    // the router also "replaces" the current location after its first navigation: the host is not asked to go where it already is
    push(to) { if (to === loc) return; loc = to; props().navigate(to); },
    replace(to) { if (to === loc) return; loc = to; props().navigate(to, { replace: true }); },
    go(delta) { globalThis.history.go(delta); },
    listen(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
    createHref: (l) => `${props().basePath.replace(/\/$/, "")}${l}`,
    destroy() { listeners.clear(); },
  };
  return {
    history,
    sync(next) {
      const n = full(next);
      if (n === loc) return; // the change this router asked for itself
      const from = loc; loc = n;
      for (const cb of [...listeners]) cb(n, from, { type: "pop", direction: "", delta: 0 } as never);
    },
  };
}

const Denied = (scopes: readonly string[]) => h("div", { role: "alert", class: "pso-denied", "data-pso": "route-denied" }, [h("h2", "Access denied"), h("p", `Your session does not include the scopes this page needs (${scopes.join(", ")}).`)]);
const Loading = () => h("div", { role: "status", "aria-live": "polite", "data-pso": "mei-loading", class: "pso-loading" }, "Loading…");
const DefaultNotFound = defineComponent({ name: "PsoMeiNotFound", render: () => h("div", { role: "status", "data-pso": "mei-not-found" }, [h("h2", "Page not found"), h("p", "This microfrontend has no page at this address.")]) });

/** A route's page wrapped in its scope check and title, like the React and Angular bindings do. */
function guarded(node: MeiRouteRecord): Component {
  const Page = node.load ? defineAsyncComponent({ loader: node.load, loadingComponent: defineComponent({ render: Loading }) }) : undefined;
  const Layout = node.layout ? defineAsyncComponent(node.layout) : undefined;
  return defineComponent({
    name: "PsoGuardedRoute",
    setup() {
      const ctx = usePsoContext();
      watchEffect(() => { const t = resolveText(node.title, ctx.value.locale); if (t && (node.scopes ?? []).every((s) => ctx.value.hasScope(s))) document.title = t; });
      return () => {
        if (!(node.scopes ?? []).every((s) => ctx.value.hasScope(s))) return Denied(node.scopes ?? []);
        const body = Page ? h(Page) : h(RouterView);
        return Layout ? h(Layout, null, { default: () => body }) : body;
      };
    },
  });
}

/** ROUTES.pso.ts paths (`/`, `/:id`) as children of the mount path. */
export function toVueRoutes(nodes: readonly MeiRouteRecord[]): RouteRecordRaw[] {
  return nodes.map((n): RouteRecordRaw => {
    const path = n.path.replace(/^\/+/, "");
    const meta = { ...(n.meta ?? {}), ...(n.scopes ? { scopes: n.scopes } : {}), ...(n.title !== undefined ? { title: n.title } : {}) };
    if (n.redirect) return { path, redirect: n.redirect, meta };
    return { path, component: guarded(n), meta, ...(n.children?.length ? { children: toVueRoutes(n.children) } : {}) } as RouteRecordRaw;
  });
}

export interface CreateMeiModuleInput {
  name: string;
  contract: string;
  routes: MeiRouteRecord[];
  middlewares?: MiddlewareDefinition[];
  /** the root component (default: a container with the router view) */
  App?: Component;
  /** replace the default not-found view of this MEI */
  NotFound?: Component;
  /** plugins of this microfrontend (Pinia, i18n...): called once per mount, on its own app */
  install?(app: App): void;
}
export interface VueMeiModule extends MeiModuleExport {
  readonly framework: "vue";
  readonly middlewares: ReadonlyArray<MiddlewareDefinition>;
  readonly routes: ReadonlyArray<MeiRouteRecord>;
  mount(element: HTMLElement, props: MeiMountProps): Promise<MeiMountHandle>;
}

/**
 * The default export of `src/module.ts` of a Vue MEI. Each mount is a separate Vue application with its own router (following the host's
 * location) and the host's context provided as `usePsoContext()`. Nothing is shared with the shell but the frozen context.
 */
export function createMeiModule(input: CreateMeiModuleInput): VueMeiModule {
  const NotFound = input.NotFound ?? DefaultNotFound;
  const Root = input.App ?? defineComponent({ name: "PsoMeiRoot", setup() { const ctx = usePsoContext(); return () => h("div", { "data-pso-mei": input.name, "data-pso-theme": ctx.value.theme, class: "pso-mei" }, [h(RouterView)]); } });
  async function mount(element: HTMLElement, first: MeiMountProps): Promise<MeiMountHandle> {
    let current = first;
    const ctx = shallowRef<PsoContext>(first.context);
    const host = createHostHistory(() => current);
    const mountPath = first.mountPath || "/";
    const router = createRouter({
      history: host.history,
      routes: [
        { path: mountPath, component: defineComponent({ name: "PsoMeiMount", render: () => h(RouterView) }), children: [...toVueRoutes(input.routes), { path: ":pathMatch(.*)*", component: NotFound }] },
        { path: "/:outside(.*)*", component: defineComponent({ render: () => null }) }, // the host is leaving this MEI: render nothing until it unmounts it
      ],
    });
    const app = createApp(defineComponent({ name: "PsoMeiApp", setup() { provide(PSO_CONTEXT, ctx); provide(PSO_MOUNT_PATH, first.mountPath); return () => h(Root); } }));
    app.config.errorHandler = (err) => current.reportError(err instanceof Error ? err : new Error(String(err)));
    app.use(router);
    input.install?.(app);
    await router.isReady(); // render the page of the current location at once, not the router's start location first
    app.mount(element);
    return {
      update(p) { current = p; if (ctx.value !== p.context) ctx.value = p.context; host.sync(p.location); },
      unmount() { app.unmount(); host.history.destroy(); },
    };
  }
  return Object.freeze({ kind: "pso-mei-module" as const, framework: "vue" as const, name: input.name, contract: input.contract, mount, middlewares: Object.freeze([...(input.middlewares ?? [])]), routes: Object.freeze([...input.routes]) });
}
