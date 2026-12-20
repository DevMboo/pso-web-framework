// A browser document for component tests under node:test: jsdom installed on the global object once per test process (import
// "@pso/testing/dom" first). Each test file runs in its own process, so documents never leak between files; resetDom() empties the
// body between tests of one file.
import { createRequire } from "node:module";
import { join } from "node:path";

const req = createRequire(join(process.cwd(), "package.json"));
type JSDOMType = typeof import("jsdom").JSDOM;
const g = globalThis as Record<string, unknown>;

// Document and ShadowRoot: Vue's v-model checks `rootNode instanceof Document` whenever it updates a field, so both must be globals.
const KEYS = ["window", "document", "Document", "HTMLDocument", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLOptionElement", "SubmitEvent", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLInputElement", "HTMLButtonElement", "HTMLFormElement", "HTMLAnchorElement", "SVGElement", "Element", "Node", "Text", "DocumentFragment", "Event", "CustomEvent", "KeyboardEvent", "MouseEvent", "InputEvent", "FocusEvent", "PopStateEvent", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "DOMParser", "XMLSerializer", "NodeFilter", "Range", "Selection", "matchMedia", "ShadowRoot", "CSSStyleSheet", "HTMLStyleElement", "HTMLTemplateElement", "customElements"];

export function installDom(url = "http://localhost/"): void {
  if (g["__psoDom"]) return;
  let JSDOM: JSDOMType;
  try { JSDOM = (req("jsdom") as typeof import("jsdom")).JSDOM; } catch { throw new Error("@pso/testing/dom needs the project's \"jsdom\" dev dependency (pso testing:install adds it)"); }
  const dom = new JSDOM("<!doctype html><html><head></head><body></body></html>", { url, pretendToBeVisual: true });
  const win = dom.window as unknown as Record<string, unknown>;
  if (typeof win["matchMedia"] !== "function") win["matchMedia"] = (q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
  for (const k of KEYS) {
    if (!(k in win)) continue;
    const v = win[k];
    Object.defineProperty(globalThis, k, { value: typeof v === "function" && /^[a-z]/.test(k) ? (v as (...a: unknown[]) => unknown).bind(dom.window) : v, configurable: true, writable: true });
  }
  g["__psoDom"] = dom;
  // React: act() environment
  // lifecycle mounts are asynchronous like in a browser (waitFor); React Testing Library turns its act() environment on itself
  if (g["IS_REACT_ACT_ENVIRONMENT"] === undefined) g["IS_REACT_ACT_ENVIRONMENT"] = false;
}

/** Empties the document between tests of one file. */
export function resetDom(): void {
  const d = g["document"] as Document | undefined;
  if (d) { d.body.innerHTML = ""; d.head.querySelectorAll("style").forEach((s) => s.remove()); }
}

installDom();
