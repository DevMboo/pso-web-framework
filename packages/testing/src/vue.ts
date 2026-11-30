// Vue component testing with Vue Test Utils: mounts a component with the PSO context a FEI would provide. Import "@pso/testing/dom"
// first; .vue files are compiled by "@pso/testing/register" (the project's own vue/compiler-sfc).
import { mount, flushPromises, type ComponentMountingOptions, type VueWrapper } from "@vue/test-utils";
import { shallowRef, type Component } from "vue";
import { createMemoryHistory, createRouter, type Router } from "vue-router";
import { PSO_CONTEXT } from "@pso/frontend-vue";
import { createTestContext, type TestContext, type TestContextOptions } from "./frontend.ts";

export interface MountWithPsoOptions<C extends Component> extends TestContextOptions {
  mount?: ComponentMountingOptions<C>;
  /** Mount inside an in-memory router at this location (for components that use useRoute / RouterLink), e.g. "/items/a-1". */
  route?: string;
  /** The route pattern the location matches (default: a catch-all; use "/items/:id" when the component reads route params). */
  routePattern?: string;
}

/** mount() of Vue Test Utils with PSO_CONTEXT provided (user, scopes, API on a fake backend, Channels, notifications, navigation).
 *  With `route`, the component is mounted inside an in-memory router and `ready` resolves once the initial navigation is done. */
export function mountWithPso<C extends Component>(component: C, o: MountWithPsoOptions<C> = {}): { wrapper: VueWrapper; pso: TestContext; router?: Router; ready: Promise<void> } {
  const pso = createTestContext(o);
  const base = (o.mount ?? {}) as ComponentMountingOptions<C> & { global?: { provide?: Record<string | symbol, unknown>; stubs?: Record<string, unknown>; plugins?: unknown[] } };
  let router: Router | undefined;
  let ready: Promise<void> = Promise.resolve();
  if (o.route !== undefined) {
    router = createRouter({ history: createMemoryHistory(), routes: [{ path: o.routePattern ?? "/:pathMatch(.*)*", component }] });
    ready = router.push(o.route).then(() => router!.isReady());
  }
  const stubs = router ? { ...(base.global?.stubs ?? {}) } : { RouterLink: { template: "<a><slot /></a>" }, ...(base.global?.stubs ?? {}) };
  const plugins = router ? [...(base.global?.plugins ?? []), router] : base.global?.plugins;
  const wrapper = mount(component, { ...base, global: { ...(base.global ?? {}), ...(plugins ? { plugins } : {}), provide: { ...(base.global?.provide ?? {}), [PSO_CONTEXT as symbol]: shallowRef(pso.context) }, stubs } } as never) as unknown as VueWrapper;
  return { wrapper, pso, ...(router ? { router } : {}), ready };
}

export { flushPromises };
