import { defineComponent, h, type PropType } from "vue";
import { RouterLink } from "vue-router";
import type { RemoteLoadError } from "@pso/frontend-client";
import PsoIcon from "./PsoIcon";

// The pages the shell shows by itself: loading, access denied, not found, a microfrontend that is unavailable, and a crash.

const btn = "mt-6 inline-flex items-center gap-2 rounded-pso bg-brand px-4 py-2 text-sm font-medium text-brand-fg hover:opacity-90";
const panel = (icon: string, title: string, tone: string, body: ReturnType<typeof h>[]) =>
  h("section", { role: "alert", class: "mx-auto mt-16 max-w-lg rounded-pso border border-line bg-surface p-8 text-center" }, [
    h("span", { class: `mx-auto block h-10 w-10 text-[2.5rem] ${tone}` }, [h(PsoIcon, { name: icon })]),
    h("h1", { class: "mt-4 text-xl font-semibold" }, title),
    h("div", { class: "mt-2 text-sm text-muted" }, body),
  ]);
const home = () => h(RouterLink, { to: "/", class: btn }, () => "Back to home");

export const Loading = defineComponent({
  name: "ShellLoading",
  props: { label: { type: String, default: "Loading" } },
  setup: (props) => () => h("div", { role: "status", "aria-live": "polite", class: "flex items-center justify-center gap-3 p-16 text-muted" }, [
    h("span", { class: "h-5 w-5 animate-spin rounded-full border-2 border-line border-t-brand", "aria-hidden": "true" }), h("span", { class: "text-sm" }, `${props.label}…`),
  ]),
});

export const Forbidden = defineComponent({
  name: "ShellForbidden",
  props: { reason: { type: String, default: "You do not have access to this area." } },
  setup: (props) => () => panel("lock", "Access denied", "text-warn", [h("p", props.reason), h("p", { class: "mt-2" }, "If you need this area, ask an administrator to grant it. Nothing was changed."), home()]),
});

export const NotFound = defineComponent({ name: "ShellNotFound", setup: () => () => panel("compass", "Page not found", "text-muted", [h("p", "There is nothing at this address."), home()]) });

const KIND: Record<string, string> = {
  "manifest-unavailable": "The release of this module could not be reached. It may be deploying, or the server is unavailable.",
  "load-failed": "The code of this module could not be loaded.",
  timeout: "The module took too long to load.",
  incompatible: "This module was built for a different version of the application and cannot run here.",
  signature: "The release of this module could not be verified, so it was not loaded.",
  untrusted: "The location of this module is not approved.",
  "manifest-invalid": "The release information of this module is invalid.",
  "bad-module": "This module is not a valid PSO microfrontend.",
  "not-registered": "This module is not registered in the application.",
};

export const RemoteUnavailable = defineComponent({
  name: "ShellRemoteUnavailable",
  props: { name: { type: String, required: true }, error: { type: Object as PropType<RemoteLoadError | Error>, required: true }, retry: { type: Function as PropType<() => void>, required: true } },
  setup: (props) => () => {
    const kind = (props.error as RemoteLoadError).kind;
    const reasons = (props.error as RemoteLoadError).reasons ?? [];
    return panel("wifi-off", `${props.name.replace(/^mei-/, "")} is unavailable`, "text-warn", [
      h("p", `${(kind && KIND[kind]) ?? "This module failed while running."} The rest of the application keeps working.`),
      reasons.length ? h("ul", { class: "mx-auto mt-2 max-w-md list-disc pl-5 text-left" }, reasons.slice(0, 4).map((x) => h("li", x))) : null,
      h("details", { class: "mt-3 text-left" }, [h("summary", { class: "cursor-pointer text-xs" }, "Technical detail"), h("p", { class: "mt-1 break-words font-mono text-xs" }, props.error.message)]),
      h("button", { type: "button", class: btn, onClick: () => props.retry() }, [h(PsoIcon, { name: "refresh" }), " Try again"]),
    ].filter(Boolean) as ReturnType<typeof h>[]);
  },
});

export const Crash = defineComponent({
  name: "ShellCrash",
  props: { error: { type: Object as PropType<Error>, required: true }, reset: { type: Function as PropType<() => void>, required: true } },
  setup: (props) => () => panel("alert-octagon", "Something went wrong", "text-bad", [
    h("p", "The application hit an unexpected error. Your data was not changed by this screen."),
    h("details", { class: "mt-3 text-left" }, [h("summary", { class: "cursor-pointer text-xs" }, "Technical detail"), h("p", { class: "mt-1 break-words font-mono text-xs" }, props.error.message)]),
    h("button", { type: "button", class: btn, onClick: () => props.reset() }, [h(PsoIcon, { name: "refresh" }), " Reload this view"]),
  ]),
});
