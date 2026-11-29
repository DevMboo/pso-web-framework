import { isSafeRedirect, type MeiModuleExport } from "@pso/frontend";
import { createApiClient } from "./api.ts";
import { createAuthManager } from "./auth.ts";
import { createChannelsManager } from "./channels.ts";
import { buildContext, createNotificationStore } from "./context.ts";
import { appLocation, mountMei, parseAppPath } from "./mei-host.ts";

/**
 * Framework-neutral development host: a stand-in for the FEI so a MEI of any framework (through its mount lifecycle) can be developed on its
 * own. Same context contract as the real shell and nothing else. Compiled only into the standalone development entry
 * (`pso frontend:dev --standalone`); it refuses to run in a production build, so simulated authentication cannot reach production.
 */
declare const __PSO_DEV__: boolean | undefined;

export interface StandaloneOptions { apiBasePath?: string; mount?: HTMLElement }

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: Array<Node | string>): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (k === "style") e.style.cssText = v; else e.setAttribute(k, v);
  e.append(...kids);
  return e;
};

export async function startStandaloneHost(mei: MeiModuleExport, o: StandaloneOptions = {}): Promise<void> {
  if (typeof __PSO_DEV__ === "undefined" || !__PSO_DEV__) throw new Error("the standalone development host cannot run in a production build");
  const root = o.mount ?? document.getElementById("root")!;
  const apiBasePath = o.apiBasePath ?? "/api";
  const auth = createAuthManager({ config: { kind: "dev-token" }, app: `standalone-${mei.name}`, origin: location.origin, basePath: "/", devTokenAllowed: true, persistDevToken: true, storage: sessionStorage });
  const api = createApiClient({ basePath: apiBasePath, origin: location.origin, auth: auth.source });
  const channels = createChannelsManager({ url: `${apiBasePath}/channels`, getToken: async () => (await auth.source.getAccessToken()) ?? "" });
  const notifications = createNotificationStore();
  const banner = el("div", { role: "note", style: "background:#7c2d12;color:#fff;padding:6px 12px;font:13px/1.4 system-ui,sans-serif" }, "Standalone development host: this simulates the FEI for local development. It does not exist in production builds.");
  const stage = el("div", { "data-pso": "standalone-stage" });
  const toasts = el("div", { "aria-live": "polite", style: "position:fixed;right:12px;bottom:12px;display:grid;gap:8px;z-index:50" });
  root.replaceChildren(banner, stage, toasts);
  notifications.subscribe(() => toasts.replaceChildren(...notifications.snapshot().map((n) => el("div", { role: n.level === "error" ? "alert" : "status", style: "background:#111827;color:#fff;padding:8px 12px;border-radius:6px;font:13px system-ui" }, n.title ? `${n.title}: ${n.message}` : n.message))));

  let handle: Awaited<ReturnType<typeof mountMei>> | undefined;
  const navigate = (to: string, n?: { replace?: boolean }) => {
    if (!isSafeRedirect(to)) throw new Error(`navigate("${to}") refused`);
    const l = parseAppPath(to);
    history[n?.replace ? "replaceState" : "pushState"](null, "", `${l.pathname}${l.search}${l.hash}`);
    refresh();
  };
  const props = () => ({ context: buildContext({ session: auth.getState(), api, channels, notifications, navigate, locale: navigator.language || "en", theme: matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light", correlationId: crypto.randomUUID(), values: {} }), mountPath: "", basePath: "/", location: appLocation("/"), navigate, reportError: (e: Error) => { stage.replaceChildren(el("div", { role: "alert" }, `${mei.name} failed: ${e.message}`)); } });
  const refresh = () => handle?.update(props());
  addEventListener("popstate", refresh);
  const render = async () => {
    const s = auth.getState();
    if (s.status === "signed-in") {
      if (!handle) { const box = el("div"); stage.replaceChildren(box); handle = await mountMei(mei, box, props()); } else refresh();
      return;
    }
    await handle?.unmount(); handle = undefined;
    const ta = el("textarea", { id: "pso-dev-token", rows: "4", spellcheck: "false", autocomplete: "off", style: "display:block;width:100%;font-family:monospace" });
    const err = el("p", { role: "alert", style: "color:#b91c1c" }, s.error ?? "");
    const form = el("form", { style: "max-width:560px;margin:48px auto;font:14px/1.5 system-ui,sans-serif" },
      el("h1", { style: "font-size:20px" }, "Development session"),
      el("p", {}, "Paste a development token (pso idp:dev token --scopes ...). It is kept in memory only and disappears when you reload."),
      el("label", { for: "pso-dev-token" }, "Access token"), ta, err, el("button", { type: "submit" }, "Start session"));
    form.addEventListener("submit", (e) => { e.preventDefault(); try { auth.signInWithToken(ta.value); } catch (x) { err.textContent = (x as Error).message; } });
    stage.replaceChildren(form);
  };
  auth.subscribe(() => { void render(); });
  await render();
}
