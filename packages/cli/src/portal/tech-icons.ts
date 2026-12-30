import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PORTAL_ASSETS } from "./content.ts";

/**
 * The documentation's technology marks: one registry, one resolution function, one sprite symbol per mark.
 * The SVG files live in portal/assets/tech (official single-colour marks from Simple Icons, reduced to their path data; licences in
 * ATTRIBUTION.md there). The colour of each mark is a CSS token (--brand-<id>), so the official colour is kept and themes can lighten
 * the near-black ones. The PSO mark is the project's own logo with its gradient.
 */
export const TECH_MARKS: Record<string, string> = {
  react: "React", angular: "Angular", vue: "Vue", spring: "Spring Boot", dotnet: ".NET", laravel: "Laravel", fastapi: "FastAPI", django: "Django", rust: "Rust", nestjs: "NestJS", fastify: "Fastify",
  java: "Java", php: "PHP", python: "Python", javascript: "JavaScript", typescript: "TypeScript", node: "Node.js",
  docker: "Docker", postgresql: "PostgreSQL", redis: "Redis", rabbitmq: "RabbitMQ", kafka: "Apache Kafka", nginx: "NGINX", keycloak: "Keycloak",
  opentelemetry: "OpenTelemetry", jaeger: "Jaeger", maven: "Apache Maven", npm: "npm", composer: "Composer", nuget: "NuGet", pypi: "PyPI", uv: "uv",
  pso: "PSO",
};

const used = new Set<string>();

/**
 * Inline reference to a technology mark. Decorative by default (the visible text names the technology); `label` makes it an image with
 * that accessible name. An unknown id fails the build, so a typo never renders a blank square.
 */
export function techIcon(id: string, o: { label?: string; cls?: string } = {}): string {
  if (!(id in TECH_MARKS)) throw new Error(`unknown technology mark "${id}" (known: ${Object.keys(TECH_MARKS).join(", ")})`);
  used.add(id);
  const a11y = o.label ? `role="img" aria-label="${o.label.replace(/"/g, "&quot;")}"` : `aria-hidden="true"`;
  return `<svg class="ti ti-${id}${o.cls ? ` ${o.cls}` : ""}" ${a11y} focusable="false"><use href="#t-${id}"/></svg>`;
}

/** The mark of a technology id used by the selectors and fence attributes (backend and frontend ids are mark ids already). */
export const markOf = (tech: string): string => (tech in TECH_MARKS ? tech : "");

/** Sprite symbols of every mark a page referenced. */
export function techSymbols(): string {
  return [...used].sort().map((id) => {
    if (id === "pso") {
      // the official logo (support/assets/branding/pso-logo.svg): its two-stop gradient, under an id of its own
      return `<symbol id="t-pso" viewBox="0 0 100 100"><linearGradient id="t-pso-g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7d90ff"/><stop offset="1" stop-color="#e66fb0"/></linearGradient><polygon points="0,0 100,0 100,60 60,100 0,100" fill="url(#t-pso-g)"/></symbol>`;
    }
    const f = join(PORTAL_ASSETS, "tech", `${id}.svg`);
    if (!existsSync(f)) throw new Error(`technology mark file missing: ${f}`);
    const d = /<path d="([^"]+)"/.exec(readFileSync(f, "utf8"))?.[1];
    if (!d || !/^[MmLlHhVvCcSsQqTtAaZz0-9.,\-\s]+$/.test(d)) throw new Error(`technology mark ${id}: not a single sanitized path`);
    return `<symbol id="t-${id}" viewBox="0 0 24 24"><path fill="currentColor" d="${d}"/></symbol>`;
  }).join("");
}

/**
 * The mark a code block shows, from explicit facts only: the block's own `tech`/`icon` attribute, the tool its command line names, the
 * Dockerfile language, or the language itself (TypeScript, Java...). A framework is never guessed from a language: TypeScript stays
 * TypeScript unless the block says React, Angular, Vue or the orchestrator. Returns "" for a block with no technology (generic file icon).
 */
export function codeMark(o: { lang: string; tech?: string; icon?: string; kind: string; firstCommand?: string; section?: string }): string {
  if (o.icon && o.icon in TECH_MARKS) return o.icon;
  if (o.tech && o.tech in TECH_MARKS) return o.tech;
  if (o.kind === "command" && o.firstCommand) {
    const tool = o.firstCommand.trim().split(/\s+/)[0]!.replace(/^\.\//, "");
    const TOOLS: Record<string, string> = { pso: "pso", "pso-dev": "pso", docker: "docker", "docker-compose": "docker", npm: "npm", npx: "npm", mvn: "maven", mvnw: "maven", "mvnw.cmd": "maven", dotnet: "dotnet", composer: "composer", uv: "uv", pip: "pypi", node: "node", cargo: "rust" };
    if (TOOLS[tool]) return TOOLS[tool]!;
    if (/^php\s+artisan\b/.test(o.firstCommand.trim())) return "laravel";
    if (/^python\s+manage\.py\b/.test(o.firstCommand.trim())) return "django";
    return "";
  }
  if (o.lang === "dockerfile") return "docker";
  // the Spring Boot section describes Spring Boot code by definition (its own page context, not a guess from the language)
  if (o.lang === "java") return o.section === "spring" ? "spring" : "java";
  const BY_LANG: Record<string, string> = { typescript: "typescript", javascript: "javascript", csharp: "dotnet", php: "php", python: "python", vue: "vue", rust: "rust" };
  return BY_LANG[o.lang] ?? "";
}
