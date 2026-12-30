import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
/** Documentation sources (the single source of truth for the portal, search, llms files and AI contexts). */
export const DOCS_ROOT = join(here, "..", "..", "docs");
export const PORTAL_ASSETS = join(here, "..", "..", "portal", "assets");
export const CLI_VERSION: string = (JSON.parse(readFileSync(join(here, "..", "..", "package.json"), "utf8")) as { version: string }).version;

export type Status = "implemented" | "partial" | "planned";

export interface SectionDef { id: string; title: string; icon: string; blurb: string }
/** Navigation order. A page's section is its folder name. */
export const SECTIONS: SectionDef[] = [
  { id: "getting-started", title: "Getting Started", icon: "rocket", blurb: "Install PSO and ship your first endpoint." },
  { id: "downloads", title: "Downloads", icon: "download", blurb: "Preview availability, requirements and release verification." },
  { id: "tutorials", title: "Tutorials", icon: "book-open", blurb: "Build a workspace, APIs, security and events step by step, in the backend you choose." },
  { id: "concepts", title: "Concepts & Architecture", icon: "blocks", blurb: "The ideas behind Path Structure Working, where every component goes, and why PSO works the way it does." },
  { id: "orchestrator", title: "Orchestrator", icon: "workflow", blurb: "Node.js + TypeScript modules, routes, controllers, requests and calls to services." },
  { id: "backends", title: "Backends & Microservices", icon: "server", blurb: "Independent services in Spring Boot, ASP.NET Core, Laravel, FastAPI or Django: what every backend shares, then each runtime on its own terms." },
  { id: "security", title: "Security", icon: "shield-check", blurb: "Deny by default, from the first request." },
  { id: "dispatch", title: "Event Dispatch", icon: "network", blurb: "Optional events between services: Redis Streams, RabbitMQ and Kafka behind one contract." },
  { id: "frontend", title: "Frontend (FEI & MEI)", icon: "panels-top-left", blurb: "An application shell and independent microfrontends, declared, validated, released and rolled back on their own." },
  { id: "testing", title: "Testing", icon: "flask-conical", blurb: "One test experience for every project: native runners, PSO testing libraries per language, one report." },
  { id: "studio", title: "PSO Studio", icon: "layout-dashboard", blurb: "The local control center: health, routes, security, containers, events, tests, frontends and deployments of a workspace, screen by screen." },
  { id: "operations", title: "Run & Deploy", icon: "container", blurb: "Local development, the infrastructure engine, containers, servers and cloud, CI/CD, observability and signed releases." },
  { id: "cli", title: "CLI Reference", icon: "terminal", blurb: "Every implemented command." },
  { id: "ai-context", title: "AI Context", icon: "bot", blurb: "Give coding assistants accurate PSO context." },
  { id: "reference", title: "Reference", icon: "book-marked", blurb: "Diagnostics, environment variables, errors, conformance and migration." },
];

export interface GroupDef { id: string; title: string; blurb: string; /** Lucide icon of a group that is not a technology (the backend groups show the runtime's mark) */ icon?: string; /** the technology's mark is shown beside the title of its pages too */ mark?: boolean }
/** The groups of a section, in navigation order: a page in docs/<section>/<group>/ belongs to one. The backend groups are the runtimes of the technology selector. */
export const GROUPS: Record<string, GroupDef[]> = {
  concepts: [
    { id: "structure", title: "Application structure", blurb: "Where every component goes, the reference CRUD and the generators.", icon: "folder-tree" },
    { id: "why", title: "Why PSO works this way", blurb: "The decisions behind the conventions.", icon: "lightbulb" },
    { id: "choices", title: "Which one to choose", blurb: "Trade-offs between the options PSO offers.", icon: "split" },
  ],
  orchestrator: [
    { id: "nestjs", title: "NestJS orchestrator", blurb: "The default of pso create orchestrator: controllers, generators, tests and containers.", mark: true },
    { id: "fastify", title: "Fastify orchestrator", blurb: "The light alternative, --runtime fastify: Fastify and its plugins under the rules of PSO.", mark: true },
    { id: "pso", title: "PSO orchestrator", blurb: "The original orchestrator, --runtime pso: what it adds and when to choose it.", mark: true },
    { id: "requests", title: "Requests and data", blurb: "DTOs, validation, guards, middleware, uploads and the request lifecycle.", icon: "arrow-left-right" },
    { id: "connections", title: "Calls and real time", blurb: "Clients of remote services and Channels.", icon: "radio" },
  ],
  backends: [
    { id: "spring", title: "Spring Boot", blurb: "Java 21, Maven and the PSO starters." },
    { id: "dotnet", title: "ASP.NET Core", blurb: "C# and .NET with the Pso.AspNetCore kit." },
    { id: "laravel", title: "Laravel", blurb: "PHP with the pso/laravel package." },
    { id: "fastapi", title: "FastAPI", blurb: "Python, async, with the pso SDK." },
    { id: "django", title: "Django", blurb: "Python, sync, with the pso SDK." },
    { id: "rust", title: "Rust (experimental)", blurb: "PSO for Rust: the PSO crates on Tokio, behind --experimental." },
  ],
  security: [
    { id: "transport", title: "Keys, TLS and identity", blurb: "TLS and mutual TLS, service identity, keys and secrets.", icon: "key-round" },
    { id: "protection", title: "Protection and auditing", blurb: "Attack prevention, rate limiting and security auditing.", icon: "shield-alert" },
  ],
  dispatch: [
    { id: "operate", title: "Reliability and operation", blurb: "Guarantees, the outbox, observability, environments, the graph and diagnostics.", icon: "activity" },
  ],
  frontend: [
    { id: "ship", title: "Release and operate", blurb: "Deployment, releases and rollback, security and troubleshooting.", icon: "rocket" },
  ],
  operations: [
    { id: "local", title: "Local development", blurb: "Run a workspace on your machine.", icon: "laptop" },
    { id: "engine", title: "Infrastructure engine", blurb: "pso.infra.json, resources, certificates, hosts, identity and the edge.", icon: "layers" },
    { id: "containers", title: "Containers and builds", blurb: "Docker, Compose and native builds.", icon: "container" },
    { id: "servers", title: "Servers and cloud", blurb: "Linux servers, releases, pipelines, rollback, Kubernetes and cloud platforms.", icon: "cloud" },
    { id: "ci", title: "CI/CD", blurb: "Continuous integration and delivery.", icon: "git-merge" },
    { id: "observability", title: "Observability", blurb: "Health checks, logs, metrics and traces.", icon: "scroll-text" },
    { id: "releases", title: "Releases and signing", blurb: "Signed packages, release integrity and trusted signers.", icon: "badge-check" },
    { id: "troubleshooting", title: "Troubleshooting", blurb: "When the infrastructure or a deployment fails.", icon: "life-buoy" },
  ],
  reference: [
    { id: "docs", title: "About this documentation", blurb: "How the documentation is written and rendered.", icon: "book-marked" },
  ],
};


/** Pages that moved: old id -> new id. The site keeps a page at each old address that sends the reader on, so links and bookmarks keep working. */
export const MOVED: Record<string, string> = {
  "spring/configuration": "backends/spring/configuration",
  "spring/database-and-h2": "backends/spring/database-and-h2",
  "spring/dispatch": "backends/spring/dispatch",
  "spring/http-client": "backends/spring/http-client",
  "spring/limits": "backends/spring/limits",
  "spring/lombok": "backends/spring/lombok",
  "spring/maven-bom": "backends/spring/maven-bom",
  "spring/overview": "backends/spring/overview",
  "spring/postgresql-crud": "backends/spring/postgresql-crud",
  "spring/security-and-cors": "backends/spring/security-and-cors",
  "spring/service-prefix": "backends/spring/service-prefix",
  "spring/storage": "backends/spring/storage",
  "microservices/hexagonal-architecture": "backends/spring/hexagonal-architecture",
  "microservices/maven-dependencies": "backends/spring/maven-dependencies",
  "microservices/persistence": "backends/spring/persistence",
  "microservices/project-structure": "backends/spring/project-structure",
  // 2026-12-21: 19 sections became 15 (Concepts & Architecture, Backends & Microservices, PSO Studio, Run & Deploy) and large sections got groups
  "architecture/overview": "concepts/structure/overview",
  "architecture/typescript-orchestrator": "concepts/structure/typescript-orchestrator",
  "architecture/reference-crud": "concepts/structure/reference-crud",
  "architecture/generators": "concepts/structure/generators",
  "architecture/structure-migration": "concepts/structure/structure-migration",
  "architecture/manual-crud-0-1": "concepts/structure/manual-crud-0-1",
  "architecture/java-microservice": "backends/spring/java-microservice",
  "decisions/why-directory-conventions": "concepts/why/why-directory-conventions",
  "decisions/why-module-pso": "concepts/why/why-module-pso",
  "decisions/why-routes-pso-mandatory": "concepts/why/why-routes-pso-mandatory",
  "decisions/why-decorators": "concepts/why/why-decorators",
  "decisions/why-no-code-execution-in-discovery": "concepts/why/why-no-code-execution-in-discovery",
  "decisions/why-deny-by-default": "concepts/why/why-deny-by-default",
  "decisions/why-dispatch-optional": "concepts/why/why-dispatch-optional",
  "decisions/why-spring-independent": "concepts/why/why-spring-independent",
  "decisions/why-minimal-bootstrap": "concepts/why/why-minimal-bootstrap",
  "decisions/why-cli-manages-infrastructure": "concepts/why/why-cli-manages-infrastructure",
  "decisions/why-no-typescript-outbox": "concepts/why/why-no-typescript-outbox",
  "decisions/controller-or-service": "concepts/choices/controller-or-service",
  "decisions/gateway-or-service-validation": "concepts/choices/gateway-or-service-validation",
  "decisions/http-or-dispatch": "concepts/choices/http-or-dispatch",
  "decisions/redis-rabbitmq-or-kafka": "concepts/choices/redis-rabbitmq-or-kafka",
  "decisions/outbox-or-direct-publish": "concepts/choices/outbox-or-direct-publish",
  "decisions/jpa-or-jdbc": "concepts/choices/jpa-or-jdbc",
  "decisions/sync-or-async": "concepts/choices/sync-or-async",
  "decisions/local-or-distributed-rate-limit": "concepts/choices/local-or-distributed-rate-limit",
  "decisions/pretty-or-json-logs": "concepts/choices/pretty-or-json-logs",
  "decisions/dev-or-production-config": "concepts/choices/dev-or-production-config",
  "reference/choosing-an-approach": "concepts/choices/choosing-an-approach",
  "orchestrator/dtos": "orchestrator/requests/dtos",
  "orchestrator/dto-validation": "orchestrator/requests/dto-validation",
  "orchestrator/guards": "orchestrator/requests/guards",
  "orchestrator/middleware-and-filters": "orchestrator/requests/middleware-and-filters",
  "orchestrator/file-uploads": "orchestrator/requests/file-uploads",
  "orchestrator/request-lifecycle": "orchestrator/requests/request-lifecycle",
  "orchestrator/upstream-clients": "orchestrator/connections/upstream-clients",
  "orchestrator/channels": "orchestrator/connections/channels",
  "microservices/service-contracts": "backends/service-contracts",
  "microservices/service-registration": "backends/service-registration",
  "microservices/security-integration": "backends/security-integration",
  "microservices/service-to-service": "backends/service-to-service",
  "microservices/runtimes": "backends/runtimes",
  "security/tls-and-mtls": "security/transport/tls-and-mtls",
  "security/service-identity": "security/transport/service-identity",
  "security/keys-and-pem": "security/transport/keys-and-pem",
  "security/secrets": "security/transport/secrets",
  "security/attack-prevention": "security/protection/attack-prevention",
  "security/rate-limiting": "security/protection/rate-limiting",
  "security/auditing": "security/protection/auditing",
  "dispatch/reliability": "dispatch/operate/reliability",
  "dispatch/outbox": "dispatch/operate/outbox",
  "dispatch/security-and-observability": "dispatch/operate/security-and-observability",
  "dispatch/local-and-production": "dispatch/operate/local-and-production",
  "dispatch/visualization": "dispatch/operate/visualization",
  "dispatch/diagnostics": "dispatch/operate/diagnostics",
  "frontend/native-deployment": "frontend/ship/native-deployment",
  "frontend/releases": "frontend/ship/releases",
  "frontend/security": "frontend/ship/security",
  "frontend/troubleshooting": "frontend/ship/troubleshooting",
  "devops/studio": "studio/overview",
  "infrastructure/studio-api-client": "studio/infrastructure-and-api-client",
  "frontend/studio": "studio/frontend",
  "testing/studio": "studio/testing-center",
  "cloud/studio-cloud": "studio/cloud",
  "devops/development-environment": "operations/local/development-environment",
  "devops/environment-configuration": "operations/local/environment-configuration",
  "devops/installed-and-development-cli": "operations/local/installed-and-development-cli",
  "infrastructure/local-development": "operations/local/local-development",
  "infrastructure/overview": "operations/engine/overview",
  "infrastructure/contract": "operations/engine/contract",
  "infrastructure/resource-lifecycle": "operations/engine/resource-lifecycle",
  "infrastructure/hosts-and-environments": "operations/engine/hosts-and-environments",
  "infrastructure/identity-reconciliation": "operations/engine/identity-reconciliation",
  "infrastructure/security-and-certificates": "operations/engine/security-and-certificates",
  "infrastructure/edge-protection": "operations/engine/edge-protection",
  "infrastructure/migration": "operations/engine/migration",
  "devops/docker": "operations/containers/docker",
  "devops/build-and-deploy": "operations/containers/build-and-deploy",
  "infrastructure/containers": "operations/containers/containers",
  "infrastructure/deployment": "operations/containers/deployment",
  "cloud/overview": "operations/servers/overview",
  "cloud/connect-a-server": "operations/servers/connect-a-server",
  "cloud/agent-and-enrollment": "operations/servers/agent-and-enrollment",
  "cloud/environments": "operations/servers/environments",
  "cloud/deployment-declarations": "operations/servers/deployment-declarations",
  "cloud/deploy-a-release": "operations/servers/deploy-a-release",
  "cloud/pipelines-and-policy": "operations/servers/pipelines-and-policy",
  "cloud/rollback-and-recovery": "operations/servers/rollback-and-recovery",
  "cloud/credentials-and-security": "operations/servers/credentials-and-security",
  "cloud/nginx-and-existing-infrastructure": "operations/servers/nginx-and-existing-infrastructure",
  "cloud/systemd-runtime": "operations/servers/systemd-runtime",
  "cloud/deploy-to-a-vps": "operations/servers/deploy-to-a-vps",
  "cloud/workloads-and-rollback-safety": "operations/servers/workloads-and-rollback-safety",
  "cloud/kubernetes": "operations/servers/kubernetes",
  "cloud/external-validation": "operations/servers/external-validation",
  "infrastructure/remote-hosts": "operations/servers/remote-hosts",
  "devops/cloud-descriptors": "operations/servers/cloud-descriptors",
  "devops/ci-cd": "operations/ci/ci-cd",
  "cloud/ci-cd-integration": "operations/ci/ci-cd-integration",
  "devops/health-and-observability": "operations/observability/health-and-observability",
  "devops/observability": "operations/observability/observability",
  "devops/logging": "operations/observability/logging",
  "infrastructure/release-integrity-and-signing": "operations/releases/release-integrity-and-signing",
  "devops/distribution-and-installation": "operations/releases/distribution-and-installation",
  "cloud/release-signing": "operations/releases/release-signing",
  "infrastructure/troubleshooting": "operations/troubleshooting/infrastructure",
  "cloud/troubleshooting": "operations/troubleshooting/cloud",
  "reference/documentation-components": "reference/docs/documentation-components",
  "reference/technology-logos": "reference/docs/technology-logos",
  "microservices/spring-boot-integration": "backends/spring/spring-boot-integration",
};

export interface DocPage {
  /** e.g. "orchestrator/routes" (unique id; the URL is `${id}.html`) */
  id: string;
  section: string;
  /** the group within the section (docs/<section>/<group>/<page>.md), when the section has groups */
  group?: string;
  title: string;
  description: string;
  order: number;
  status: Status;
  keywords: string[];
  related: string[];
  prerequisites: string[];
  /** Markdown body with directives still unexpanded */
  markdown: string;
  /** true when produced from code (CLI reference, config, diagnostics) rather than a file */
  generated: boolean;
  /** AI-context scope definition, when this page is a scope (docs/ai-context/scopes) */
  scope?: { id: string; base: boolean; requires: string[] };
}

export const pageUrl = (id: string): string => `${id}.html`;

/** Minimal front matter: `key: value`, `key: [a, b]`, optional quotes. No YAML dependency, no code execution. */
export function parseFrontMatter(text: string): { data: Record<string, string | string[] | number | boolean>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { data: {}, body: text };
  const data: Record<string, string | string[] | number | boolean> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const raw = kv[2]!.trim();
    const unq = (s: string) => s.trim().replace(/^(["'])(.*)\1$/, "$2");
    if (raw.startsWith("[") && raw.endsWith("]")) data[kv[1]!] = raw.slice(1, -1).split(",").map(unq).filter(Boolean);
    else if (raw === "true" || raw === "false") data[kv[1]!] = raw === "true";
    else if (/^-?\d+$/.test(raw)) data[kv[1]!] = Number(raw);
    else data[kv[1]!] = unq(raw);
  }
  return { data, body: text.slice(m[0].length) };
}

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir).sort()) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) { if (n !== "examples") walk(p, out); }
    else if (n.endsWith(".md")) out.push(p);
  }
  return out;
}

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

export function loadWrittenPages(root = DOCS_ROOT): DocPage[] {
  const pages: DocPage[] = [];
  for (const file of walk(root)) {
    const rel = relative(root, file).split(sep).join("/");
    const { data, body } = parseFrontMatter(readFileSync(file, "utf8").replace(/^﻿/, ""));
    const parts = rel.replace(/\.md$/, "").split("/");
    const id = parts.join("/");
    const section = parts.length > 1 ? parts[0]! : "root";
    // only a section with declared groups has them (ai-context/scopes/ is a folder of scope pages, not a group)
    const group = parts.length > 2 && GROUPS[section] ? parts[1]! : undefined;
    if (group !== undefined && !GROUPS[section]!.some((g) => g.id === group)) throw new Error(`${rel}: "${group}" is not a group of the section "${section}" (GROUPS in content.ts)`);
    // The status rule is in support/docs/documentation-authoring.md ("Page status"). An unknown value is an error, never a silent
    // "implemented": a page once carried "stable", which no reader saw and no rule defined.
    if (data["status"] !== undefined && !["implemented", "partial", "planned"].includes(String(data["status"]))) throw new Error(`${rel}: status "${String(data["status"])}" is not one of implemented, partial, planned (see "Page status" in support/docs/documentation-authoring.md)`);
    const status = (["implemented", "partial", "planned"] as const).find((s) => s === data["status"]) ?? "implemented";
    const page: DocPage = {
      id, section, title: String(data["title"] ?? /^#\s+(.+)$/m.exec(body)?.[1] ?? id), description: String(data["description"] ?? ""),
      order: typeof data["order"] === "number" ? data["order"] : 100, status, keywords: list(data["keywords"]), related: list(data["related"]),
      prerequisites: list(data["prerequisites"]), markdown: body.trim() + "\n", generated: false,
    };
    if (group !== undefined) page.group = group;
    if (typeof data["scope"] === "string") page.scope = { id: data["scope"], base: data["base"] === true, requires: list(data["requires"]) };
    pages.push(page);
  }
  return pages;
}

export function sortPages(pages: DocPage[]): DocPage[] {
  const rank = (s: string) => { const i = SECTIONS.findIndex((x) => x.id === s); return i < 0 ? 99 : i; };
  const groupRank = (p: DocPage) => p.group === undefined ? -1 : (GROUPS[p.section] ?? []).findIndex((g) => g.id === p.group);
  return [...pages].sort((a, b) => rank(a.section) - rank(b.section) || groupRank(a) - groupRank(b) || a.order - b.order || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
}

export const slugify = (s: string): string => s.toLowerCase().replace(/<[^>]+>/g, "").replace(/[`*~]/g, "").replace(/[._]/g, "-").replace(/&[a-z]+;/g, "").replace(/[^a-z0-9\s-]/g, "").trim().replace(/\s+/g, "-").replace(/-+/g, "-");
