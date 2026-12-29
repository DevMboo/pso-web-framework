import { GROUPS, SECTIONS, type DocPage, type Status } from "./content.ts";
import { useIcon } from "./icons.ts";
import { techIcon } from "./tech-icons.ts";
import { esc, TECHS, TECH_DEFAULT } from "./render.ts";

// A fresh tag per static export prevents Pages/CDN caches from mixing old scripts
// with newly generated HTML and search data after a same-version docs update.
const ASSET_TAG = Date.now().toString(36);

/** Page descriptions and command summaries are plain text that may contain `code spans`: shown as code in the page, as plain text in meta tags. */
export const inlineCode = (text: string): string => esc(text).replace(/`([^`\n]+)`/g, "<code>$1</code>");
export const plainText = (text: string): string => text.replace(/`([^`\n]+)`/g, "$1");

export interface SiteVersion { version: string; label: string; current: boolean }
export interface PageModel {
  page: DocPage;
  bodyHtml: string;
  headings: Array<{ depth: number; id: string; text: string }>;
  root: string;
  pages: DocPage[];
  version: string;
  versions: SiteVersion[];
  repository?: string;
  relatedPages: DocPage[];
  prev?: DocPage;
  next?: DocPage;
}

const STATUS_LABEL: Record<Status, string> = { implemented: "Implemented", partial: "Partial", planned: "Not implemented" };
export const statusBadge = (s: Status): string => `<span class="badge badge-${s}">${STATUS_LABEL[s]}</span>`;

function head(m: { title: string; description: string; root: string; version: string }): string {
  return `<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(m.title)} · PSO Web ${esc(m.version)}</title><meta name="description" content="${esc(plainText(m.description))}"><meta name="color-scheme" content="dark light"><meta name="pso-docs-version" content="${esc(m.version)}"><link rel="icon" href="${m.root}favicon.svg" type="image/svg+xml"><link rel="icon" href="${m.root}favicon.ico" sizes="any"><link rel="apple-touch-icon" href="${m.root}favicon-180.png"><link rel="stylesheet" href="${m.root}assets/portal.css?v=${ASSET_TAG}"><script src="${m.root}assets/theme-init.js?v=${ASSET_TAG}"></script></head>`;
}

/** The reader's technologies: they choose the variant of every adaptive example (persisted in this browser; ?backend=&frontend= in a link). */
/**
 * The backend and frontend selectors. Each is a button with a listbox (logo, name, language, the active mark); the native select under
 * it stays the single source of the preference (portal.js persists it, links carry it, the variants follow it) and is hidden from
 * assistive technology so the control is announced once. `where` keeps the ids unique (the header and the mobile sidebar).
 */
function techSelect(where: "top" | "side"): string {
  const sel = (axis: "backend" | "frontend", label: string) => {
    const id = `tdd-${where}-${axis}`;
    const def = TECHS[axis].find(([t]) => t === TECH_DEFAULT[axis])!;
    const options = TECHS[axis].map(([t, n, lang]) => `<li role="option" id="${id}-o-${t}" data-tech="${t}" aria-selected="${t === TECH_DEFAULT[axis]}">${techIcon(t)}<span class="tech-dd-name">${esc(n)}</span><span class="tech-dd-lang">${esc(lang)}</span>${useIcon("check", "icon tech-dd-check")}</li>`).join("");
    return `<div class="tech-dd" data-tech-dd="${axis}"><span class="tech-pick-label" id="${id}-l">${label}</span>`
      + `<button type="button" class="tech-dd-btn" id="${id}-b" aria-haspopup="listbox" aria-expanded="false" aria-controls="${id}-m" aria-labelledby="${id}-l ${id}-b">`
      + `<span class="tech-dd-value">${techIcon(def[0])}<span class="tech-dd-name">${esc(def[1])}</span></span>${useIcon("chevron-down", "icon tech-dd-caret")}</button>`
      + `<ul class="tech-dd-menu" role="listbox" id="${id}-m" aria-labelledby="${id}-l" tabindex="-1" hidden>${options}</ul>`
      + `<select class="tech-native" data-tech-select="${axis}" aria-hidden="true" tabindex="-1">${TECHS[axis].map(([t, n]) => `<option value="${t}"${t === TECH_DEFAULT[axis] ? " selected" : ""}>${esc(n)}</option>`).join("")}</select></div>`;
  };
  return `<div class="tech-select" role="group" aria-label="Technologies shown in examples">${sel("backend", "Backend")}${sel("frontend", "Frontend")}</div>`;
}

function header(root: string, version: string, versions: SiteVersion[], repository?: string): string {
  const opts = versions.map((v) => `<option value="${esc(v.version)}"${v.current ? " selected" : ""} data-href="${v.current ? "" : `${root}v/${esc(v.version)}/index.html`}">${esc(v.label)}</option>`).join("");
  return `<header class="top"><a class="skip" href="#main">Skip to content</a><button class="icon-btn menu-btn" type="button" aria-label="Open navigation" aria-expanded="false" aria-controls="sidebar">${useIcon("menu")}</button><a class="brand" href="${root}index.html" aria-label="PSO Web documentation home"><img src="${root}favicon.svg" alt="" width="22" height="22"><span class="brand-name">PSO <b>Web</b></span></a>
<nav class="top-nav" aria-label="Product"><a href="${root}getting-started/introduction.html">Docs</a><a href="${root}downloads/index.html">Downloads</a><a href="${root}orchestrator/architecture.html">Orchestrator</a><a href="${root}cli/index.html">CLI</a><a href="${root}concepts/structure/overview.html">Architecture</a><a class="top-ai" href="${root}ai-context/overview.html">${useIcon("bot")}AI Context</a></nav>
<div class="top-tools">${techSelect("top")}<button class="search-btn" type="button" aria-keyshortcuts="Control+K" data-search-open>${useIcon("search")}<span class="search-btn-label">Search</span><kbd aria-hidden="true">Ctrl K</kbd></button><label class="visually-hidden" for="version-select">Documentation version</label><select id="version-select" class="version" data-version-select>${opts}</select>${repository ? `<a class="icon-btn" href="${esc(repository)}" rel="noopener noreferrer" aria-label="Source repository">${useIcon("git-branch")}</a>` : ""}<button class="icon-btn" type="button" id="theme-toggle" aria-label="Switch color theme" aria-pressed="false">${useIcon("sun")}${useIcon("moon")}</button></div></header>`;
}

function sidebar(m: PageModel): string {
  const bySection = new Map<string, DocPage[]>();
  for (const p of m.pages) if (!(bySection.get(p.section) ?? bySection.set(p.section, []).get(p.section)!).includes(p)) bySection.get(p.section)!.push(p);
  const groups = SECTIONS.filter((s) => bySection.has(s.id)).map((s) => {
    const items = bySection.get(s.id)!.filter((p) => !(p.scope && p.id.startsWith("ai-context/scopes/")) || p.section === m.page.section);
    const open = m.page.section === s.id;
    const link = (p: DocPage) => `<li><a href="${m.root}${p.id}.html"${p.id === m.page.id ? ' aria-current="page"' : ""}>${esc(p.title.replace(/^pso /, "pso "))}${p.status !== "implemented" ? ` <span class="nav-status nav-${p.status}" title="${STATUS_LABEL[p.status]}">${p.status === "planned" ? "planned" : "partial"}</span>` : ""}</a></li>`;
    // a section with groups lists its own pages, then each group as a nested, collapsible list: a Backends group is marked with the runtime's logo, any other group with its icon
    const sub = (GROUPS[s.id] ?? []).filter((g) => items.some((p) => p.group === g.id)).map((g) => `<li class="nav-group"><details class="nav-sub" data-group="${s.id}/${g.id}"${g.icon ? "" : ` data-tech="${g.id}"`}${m.page.section === s.id && m.page.group === g.id ? " open" : ""}><summary>${g.icon ? useIcon(g.icon, "icon nav-mark") : techIcon(g.id, { cls: "nav-mark" })}<span>${esc(g.title)}</span>${useIcon("chevron-right", "icon chev")}</summary><ul>${items.filter((p) => p.group === g.id).map(link).join("")}</ul></details></li>`).join("");
    return `<details class="nav-section" data-section="${s.id}"${open ? " open" : ""}><summary>${useIcon(s.icon)}<span>${esc(s.title)}</span>${useIcon("chevron-right", "icon chev")}</summary><ul>${items.filter((p) => p.group === undefined).map(link).join("")}${sub}</ul></details>`;
  });
  return `<aside class="sidebar" id="sidebar" aria-label="Documentation navigation"><div class="sidebar-tech">${techSelect("side")}</div><nav>${groups.join("")}</nav></aside>`;
}

function toc(m: PageModel): string {
  const items = m.headings.map((h) => `<li class="toc-${h.depth}"><a href="#${h.id}">${esc(h.text)}</a></li>`).join("");
  const rel = m.relatedPages.length ? `<div class="toc-related"><p class="toc-title">Related concepts</p><ul>${m.relatedPages.map((p) => `<li><a href="${m.root}${p.id}.html">${esc(p.title)}</a></li>`).join("")}</ul></div>` : "";
  return `<aside class="toc" aria-label="On this page">${items ? `<p class="toc-title">On this page</p><ul>${items}</ul>` : ""}${rel}</aside>`;
}

export function pageHtml(m: PageModel): string {
  const p = m.page, sec = SECTIONS.find((s) => s.id === p.section), grp = (GROUPS[p.section] ?? []).find((g) => g.id === p.group);
  const prereq = p.prerequisites.length ? `<section class="prereq" aria-label="Prerequisites"><h2 class="prereq-title">${useIcon("circle-check")}Prerequisites</h2><ul>${p.prerequisites.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></section>` : "";
  const planned = p.status === "planned" ? `<aside class="callout callout-status" role="note"><div class="callout-title">${useIcon("circle-dashed")}<span>Not implemented in PSO Web ${esc(m.version)}</span></div><div class="callout-body"><p>This page describes the intended design. The feature does not exist yet: there are no commands or APIs to call, and AI contexts exported by PSO tell assistants not to use it.</p></div></aside>` : p.status === "partial" ? `<aside class="callout callout-warning" role="note"><div class="callout-title">${useIcon("triangle-alert")}<span>Partially implemented</span></div><div class="callout-body"><p>Part of what this page covers does not exist in PSO Web ${esc(m.version)} yet. The status note below names it; everything else on the page works.</p></div></aside>` : "";
  const pn = `<nav class="prevnext" aria-label="Previous and next page">${m.prev ? `<a class="prev" href="${m.root}${m.prev.id}.html" rel="prev">${useIcon("arrow-left")}<span><small>Previous</small>${esc(m.prev.title)}</span></a>` : "<span></span>"}${m.next ? `<a class="next" href="${m.root}${m.next.id}.html" rel="next"><span><small>Next</small>${esc(m.next.title)}</span>${useIcon("arrow-right")}</a>` : ""}</nav>`;
  const aiCopy = p.scope ? `<div class="page-actions"><button class="btn btn-ghost" type="button" data-copy-scope="${esc(p.scope.id)}">${useIcon("copy")}<span class="copy-label">Copy this context for an AI assistant</span></button></div>` : "";
  return `<!doctype html><html lang="en" data-theme="dark">${head({ title: p.title, description: p.description, root: m.root, version: m.version })}<body>${"__SPRITE__"}${header(m.root, m.version, m.versions, m.repository)}<div class="shell">${sidebar(m)}<main id="main" class="content" tabindex="-1"><article><nav class="crumbs" aria-label="Breadcrumb"><a href="${m.root}index.html">Docs</a>${sec ? `<span aria-hidden="true">/</span><span>${esc(sec.title)}</span>` : ""}${grp ? `<span aria-hidden="true">/</span><span>${esc(grp.title)}</span>` : ""}</nav><div class="article-head">${grp?.mark ? techIcon(grp.id, { cls: "title-mark" }) : ""}<h1>${esc(p.title)}</h1>${p.status !== "implemented" ? statusBadge(p.status) : ""}</div>${p.description ? `<p class="lead">${inlineCode(p.description)}</p>` : ""}${prereq}${planned}${aiCopy}<div class="prose">${m.bodyHtml}</div>${pn}</article></main>${toc(m)}</div>${footer(m)}<div id="sr-status" class="visually-hidden" role="status" aria-live="polite"></div>${scripts(m.root)}</body></html>`;
}

const footer = (m: { version: string; root: string }) => `<footer class="foot"><span>PSO Web documentation ${esc(m.version)}</span><span>Structure declares. Modules compose. Contracts validate. The framework executes.</span><a href="${m.root}downloads/code-signing-policy.html">Code signing policy</a><a href="${m.root}downloads/privacy-policy.html">Privacy policy</a><a href="${m.root}reference/docs/technology-logos.html">Technology logos</a><a href="${m.root}llms.txt">llms.txt</a></footer>`;
const scripts = (root: string) => `<script src="${root}search-index.js?v=${ASSET_TAG}" defer></script><script src="${root}ai-data.js?v=${ASSET_TAG}" defer></script><script src="${root}assets/portal.js?v=${ASSET_TAG}" defer></script>`;

export interface HomeModel { root: string; version: string; versions: SiteVersion[]; repository?: string; pages: DocPage[]; codeHtml: string; diagrams: { discovery: string; lifecycle: string; distributed: string } }

/** The release this documentation describes (the CLI and its APIs report the same version). */
export const RELEASE_LABEL = "0.3.2";

/**
 * The ecosystem map of the home page: what talks to what, drawn from the implemented architecture. Requests go from a shell or
 * microfrontend through PSO Edge to the orchestrator, which calls the services; PSO Dispatch (events between services and the
 * orchestrator) and PSO Channels (notifications to the browser) are optional and drawn dashed. Each technology links to its page with
 * that technology selected for the examples. The motion is decorative: it stops under prefers-reduced-motion, and the map reads the same.
 */
function ecosystemMap(r: string): string {
  const tech = (axis: "backend" | "frontend", id: string, name: string, lang: string, page: string) =>
    `<a class="eco-node eco-tech" href="${r}${page}.html?${axis}=${id}">${techIcon(id, { cls: "eco-mark" })}<span class="eco-text"><strong>${esc(name)}</strong><small>${esc(lang)}</small></span></a>`;
  const fronts = [["react", "React"], ["angular", "Angular"], ["vue", "Vue"]].map(([id, n]) => tech("frontend", id!, n!, "FEI shell and MEIs", "frontend/frameworks")).join("");
  const backs = TECHS.backend.map(([id, n, l]) => tech("backend", id, n, l, "backends/runtimes")).join("");
  const lane = (cls: string, label: string) => `<div class="eco-lane ${cls}" aria-hidden="true"><span class="eco-track"><span class="eco-pulse"></span></span><span class="eco-lane-label">${label}</span></div>`;
  return `<figure class="eco" aria-labelledby="eco-caption">
<div class="eco-map">
  <div class="eco-col"><p class="eco-col-title">${useIcon("panels-top-left")}Frontends</p>${fronts}</div>
  <div class="eco-links">${lane("eco-req", "HTTP")}${lane("eco-ch", "Channels")}</div>
  <div class="eco-col eco-mid"><a class="eco-node eco-edge" href="${r}operations/engine/edge-protection.html">${techIcon("pso", { cls: "eco-mark" })}<span class="eco-text"><strong>PSO Edge</strong><small>TLS, routing, security headers</small></span></a><a class="eco-node eco-orch" href="${r}orchestrator/architecture.html">${techIcon("pso", { cls: "eco-mark" })}<span class="eco-text"><strong>PSO orchestrator</strong><small>Node.js, TypeScript, ROUTES.pso.ts</small><span class="eco-runtime">${techIcon("node")}${techIcon("typescript")}</span></span></a></div>
  <div class="eco-links">${lane("eco-req", "HTTP, mTLS")}</div>
  <div class="eco-col eco-back"><p class="eco-col-title">${useIcon("server")}Backend services</p>${backs}<div class="eco-bus" aria-hidden="true"><span class="eco-bus-pulse"></span></div></div>
</div>
<figcaption id="eco-caption"><span class="eco-key eco-key-req">Requests: a shell or microfrontend calls the orchestrator through PSO Edge; the orchestrator calls the services it declares.</span><span class="eco-key eco-key-ev">Events, optional: PSO Dispatch on Redis Streams, RabbitMQ or Kafka, between any of the services and the orchestrator.</span><span class="eco-key eco-key-ch">Notifications, optional: PSO Channels pushes from the orchestrator to the browser.</span></figcaption>
</figure>`;
}

export function homeHtml(h: HomeModel): string {
  const r = h.root;
  const card = (icon: string, title: string, text: string, href: string, status: Status = "implemented") => `<a class="card" href="${r}${href}.html"><span class="card-icon">${useIcon(icon)}</span><span class="card-title">${esc(title)} ${status !== "implemented" ? statusBadge(status) : ""}</span><span class="card-text">${esc(text)}</span></a>`;
  const shared = [
    ["shield-check", "PSO Security", "security/secure-routing"], ["workflow", "PSO Dispatch", "dispatch/overview"], ["radio", "PSO Channels", "orchestrator/connections/channels"],
    ["flask-conical", "PSO Testing", "testing/overview"], ["layers", "PSO Infra", "operations/engine/overview"], ["globe", "PSO Edge", "operations/engine/edge-protection"],
  ].filter(([, , p]) => h.pages.some((x) => x.id === p)).map(([i, t, p]) => `<a class="cap" href="${r}${p}.html">${useIcon(i!)}<span>${esc(t!)}</span></a>`).join("");
  const features = [
    card("terminal", "CLI-driven development", "Create workspaces, orchestrators, services in five backend runtimes, shells and microfrontends in three frameworks; generators edit code and re-validate it.", "cli/index"),
    card("layers", "Structural discovery", "The tree is parsed, never executed: files are classified by name and place, validated and turned into a deterministic manifest.", "concepts/structural-discovery"),
    card("blocks", "Module composition", "MODULE.pso.ts composes controllers and providers. ROUTES.pso.ts declares what is exposed. Decorators alone expose nothing.", "orchestrator/module"),
    card("shield-check", "Secure routing", "Deny by default. JWT/JWKS guards fail closed, scopes are enforced by the orchestrator and again by every service, in every runtime.", "security/secure-routing"),
    card("server", "Five backend runtimes", "Spring Boot by default; ASP.NET Core, Laravel, FastAPI and Django with their own tools, behind the same security, problem and messaging contracts.", "backends/runtimes"),
    card("workflow", "Optional event dispatch", "One event contract across TypeScript, Java, C#, PHP and Python, on Redis Streams, RabbitMQ or Kafka. At-least-once, disabled by default.", "dispatch/overview"),
    card("flask-conical", "Native testing", "pso test runs each project's own runner and reports one result, with structured differences, coverage and history.", "testing/overview"),
    card("container", "Integrated DevOps", "pso dev, build, Docker/Compose/CI generation and release-based deployment with rollback. Running containers is not yet verified here.", "operations/local/development-environment", "partial"),
  ].filter((c) => { const href = /href="[^"]*?([\w-]+\/[\w-]+)\.html"/.exec(c)?.[1]; return !href || h.pages.some((p) => p.id === href); }).join("");
  const sections = SECTIONS.filter((s) => h.pages.some((p) => p.section === s.id)).map((s) => { const first = h.pages.filter((p) => p.section === s.id).sort((a, b) => a.order - b.order)[0]!; return `<a class="section-link" href="${r}${first.id}.html">${useIcon(s.icon)}<span><strong>${esc(s.title)}</strong><small>${esc(s.blurb)}</small></span></a>`; }).join("");
  const trio = [["MODULE.pso.ts", "Composition", "Which controllers and providers belong together."], ["ROUTES.pso.ts", "Declaration", "Which endpoints exist, and under which security policy."], ["*.controller.ts", "Implementation", "What each endpoint does. Never exposed on its own."]].map(([f, t, d]) => `<div class="trio-item"><code>${f}</code><strong>${t}</strong><span>${d}</span></div>`).join('<span class="trio-plus" aria-hidden="true">+</span>');
  const m = { root: r, version: h.version };
  return `<!doctype html><html lang="en" data-theme="dark">${head({ title: "PSO Web Framework", description: "One ecosystem for distributed web applications: React, Angular and Vue frontends, a declarative TypeScript orchestrator, and Spring Boot, ASP.NET Core, Laravel, FastAPI and Django services.", ...m })}<body class="home">${"__SPRITE__"}${header(r, h.version, h.versions, h.repository)}<main id="main" tabindex="-1">
<section class="hero hero-eco"><div class="hero-copy"><a class="release-tag" href="${r}downloads/index.html">PSO Web ${RELEASE_LABEL}</a><h1>One ecosystem for every layer</h1><p class="hero-text">Three frontend frameworks, one declarative orchestrator and five backend runtimes, held to one architecture.</p>
<div class="hero-actions"><a class="btn btn-primary" href="${r}getting-started/introduction.html">${useIcon("rocket")}Get started</a><a class="btn" href="${r}downloads/index.html">${useIcon("download")}Downloads</a></div></div>
${ecosystemMap(r)}</section>
<section class="block shared-caps" aria-labelledby="caps-title"><h2 id="caps-title">Shared by every runtime</h2><p class="block-lead">The same security, messaging, notifications, testing, infrastructure and edge, whichever backend and frontend you choose.</p><div class="caps">${shared}</div></section>
<section class="philosophy" aria-label="Philosophy"><p><span>Structure declares.</span> <span>Modules compose.</span> <span>Contracts validate.</span> <span>The framework executes.</span></p></section>
<section class="block"><h2>What PSO gives you</h2><p class="block-lead">Every card links to the page that explains it, including what is not finished.</p><div class="cards">${features}</div></section>
<section class="block"><h2>Three files, one invariant</h2><p class="block-lead">An endpoint exists if and only if it is declared in the route registry, belongs to a valid module, references a compatible decorated action and passes validation.</p><div class="trio">${trio}</div><div class="hero-code home-entry"><div class="hero-code-title">src/main.ts</div>${h.codeHtml}<p class="hero-code-note">That is the whole entry point of an orchestrator. <code>bootstrap()</code> discovers the compiled modules, validates them with the same rules as <code>pso validate</code>, resolves dependencies and activates only the routes declared in <code>ROUTES.pso.ts</code>.</p></div></section>
<section class="block"><h2>See how it works</h2><p class="block-lead">Select any step to read its responsibility. These diagrams describe the implemented behavior.</p>${h.diagrams.discovery}${h.diagrams.lifecycle}${h.diagrams.distributed}</section>
<section class="block"><h2>Explore the documentation</h2><div class="section-links">${sections}</div></section>
</main>${footer(m)}<div id="sr-status" class="visually-hidden" role="status" aria-live="polite"></div>${scripts(r)}</body></html>`;
}
