import type { MeiLocation, MeiModuleExport, MeiMountHandle, MeiMountProps } from "@pso/frontend";
import type { RemoteLoader } from "./remote.ts";

/**
 * Host side of the framework-neutral MEI lifecycle (contract 1.1). A shell of any framework mounts a MEI of any framework through these
 * functions: they own the element the MEI renders into, guarantee that `update` never reaches an unmounted MEI and that `unmount` runs once
 * and always empties the element, and turn every failure of the MEI (while mounting, updating or reported later) into one error callback.
 */

export class MeiMountError extends Error {
  readonly remote: string;
  constructor(remote: string, message: string, cause?: unknown) { super(message); this.name = "MeiMountError"; this.remote = remote; if (cause !== undefined) this.cause = cause; }
}

/** Mounts a loaded module into `element`. Resolves to a guarded handle; rejects with MeiMountError when the module cannot mount. */
export async function mountMei(mod: MeiModuleExport, element: HTMLElement, props: MeiMountProps): Promise<MeiMountHandle> {
  if (typeof mod.mount !== "function") throw new MeiMountError(mod.name, `"${mod.name}" (context contract ${mod.contract}) exports only a React component: it needs a React shell, or a rebuild with PSO 0.3+ (contract 1.1)`);
  let inner: MeiMountHandle;
  try { inner = await mod.mount(element, props); }
  catch (e) { element.replaceChildren(); throw new MeiMountError(mod.name, `"${mod.name}" failed to start: ${(e as Error)?.message ?? String(e)}`, e); }
  if (!inner || typeof inner.update !== "function" || typeof inner.unmount !== "function") { element.replaceChildren(); throw new MeiMountError(mod.name, `"${mod.name}" mount() did not return { update, unmount }`); }
  let live = true;
  return {
    update(p) { if (!live) return; try { inner.update(p); } catch (e) { props.reportError(e as Error); } },
    async unmount() {
      if (!live) return;
      live = false;
      try { await inner.unmount(); } catch { /* a failing unmount must not keep the shell from moving on */ }
      element.replaceChildren(); // whatever the MEI left behind
    },
  };
}

/** The application location of the browser (without the shell's base path). */
export function appLocation(basePath: string, loc: { pathname: string; search: string; hash: string } = location): MeiLocation {
  const b0 = basePath.replace(/\/$/, "");
  const pathname = (b0 && loc.pathname.startsWith(b0) ? loc.pathname.slice(b0.length) : loc.pathname) || "/";
  return { pathname, search: loc.search, hash: loc.hash };
}
export const sameLocation = (a: MeiLocation | undefined, b: MeiLocation | undefined): boolean => !!a && !!b && a.pathname === b.pathname && a.search === b.search && a.hash === b.hash;
/** Splits an application path (`/customers/42?x=1#y`) into a location. */
export function parseAppPath(to: string): MeiLocation {
  const u = new URL(to, "http://pso.invalid");
  return { pathname: u.pathname, search: u.search, hash: u.hash };
}

export type OutletState = { state: "loading" } | { state: "mounted"; module: MeiModuleExport } | { state: "failed"; error: Error };

export interface MeiOutletOptions {
  name: string;
  loader: RemoteLoader;
  /** the element the shell reserved for the MEI; the controller creates the MEI's own container inside it */
  element: HTMLElement;
  /** current props (context, location, navigate); called on mount and on every `refresh()` */
  props(): Omit<MeiMountProps, "reportError">;
  onState(s: OutletState): void;
}

/**
 * One mounted MEI inside a shell: loads it (through the approved loader), mounts it, forwards location/context changes, reports its failures
 * and cleans up. The shell framework only calls `refresh()` when its router or context changes, `retry()` from its error page and `destroy()`.
 */
export function createMeiOutlet(o: MeiOutletOptions): { refresh(): void; retry(): void; destroy(): Promise<void> } {
  let handle: MeiMountHandle | undefined;
  let gen = 0;
  let destroyed = false;
  let container: HTMLElement | undefined;
  const fail = (g: number, e: Error) => {
    if (g !== gen || destroyed) return;
    const h = handle; handle = undefined;
    void h?.unmount();
    o.onState({ state: "failed", error: e });
  };
  const start = async (force: boolean) => {
    const g = ++gen;
    o.onState({ state: "loading" });
    try {
      const mod = await o.loader.load(o.name, force ? { force: true } : {});
      if (g !== gen || destroyed) return;
      container?.remove();
      container = document.createElement("div");
      container.dataset["psoMeiHost"] = o.name;
      container.className = "pso-mei-host";
      o.element.appendChild(container);
      const props: MeiMountProps = { ...o.props(), reportError: (e) => fail(g, e) };
      const h = await mountMei(mod, container, props);
      if (g !== gen || destroyed) { await h.unmount(); return; }
      handle = h;
      o.onState({ state: "mounted", module: mod });
    } catch (e) { fail(g, e as Error); }
  };
  void start(false);
  return {
    refresh() { const g = gen; handle?.update({ ...o.props(), reportError: (e) => fail(g, e) }); },
    retry() { const h = handle; handle = undefined; void h?.unmount(); void start(true); },
    async destroy() { destroyed = true; gen++; const h = handle; handle = undefined; await h?.unmount(); container?.remove(); },
  };
}
