/**
 * The catalog of project runtimes and frontend frameworks PSO supports: the single place that says which ones exist and what is common
 * to all of them (how a service is reached, checked and contained). Everything language specific (templates, generators, build tools)
 * belongs to the CLI's runtime integrations; this file holds only the facts that the workspace model, the validation, the infrastructure
 * engine and Studio must agree on.
 */

export const SERVICE_RUNTIMES = ["node", "spring-boot", "dotnet", "laravel", "fastapi", "django", "rust"] as const;
export type ServiceRuntime = (typeof SERVICE_RUNTIMES)[number];

/**
 * The orchestrators PSO creates (`pso create orchestrator --runtime`). Each one is a project of the runtime "node" that follows the same
 * PSO rules: MODULE.pso.ts and ROUTES.pso.ts decide what exists and who may call it. They differ in what runs the controllers.
 * A new one is an entry here, a template and an integration in the CLI.
 */
export const ORCHESTRATOR_RUNTIMES = ["nestjs", "fastify", "pso"] as const;
export type OrchestratorRuntime = (typeof ORCHESTRATOR_RUNTIMES)[number];
export const DEFAULT_ORCHESTRATOR_RUNTIME: OrchestratorRuntime = "nestjs";
export interface OrchestratorFacts {
  id: OrchestratorRuntime;
  framework: string;
  /** the project template in the CLI */
  template: string;
  structures: readonly string[];
  /** Dispatch, Channels and file uploads: the commands that write or read their code are refused for an orchestrator without them */
  messaging: boolean;
}
export const ORCHESTRATORS: Readonly<Record<OrchestratorRuntime, OrchestratorFacts>> = {
  nestjs: { id: "nestjs", framework: "NestJS", template: "orchestrator-nestjs", structures: ["modular"], messaging: false },
  fastify: { id: "fastify", framework: "Fastify", template: "orchestrator-fastify", structures: ["modular"], messaging: false },
  pso: { id: "pso", framework: "PSO orchestrator (Node.js)", template: "orchestrator-modular", structures: ["modular", "legacy"], messaging: true },
};
export const isOrchestratorRuntime = (v: unknown): v is OrchestratorRuntime => typeof v === "string" && (ORCHESTRATOR_RUNTIMES as readonly string[]).includes(v);
/** The orchestrator a declaration names; without `framework` it is the PSO one (every workspace before NestJS). */
export const orchestratorRuntimeOf = (s: { framework?: unknown }): OrchestratorRuntime => (isOrchestratorRuntime(s.framework) ? s.framework : "pso");

/** The runtimes a microservice (role "service") can use; the orchestrator is always node. */
export const BACKEND_RUNTIMES = ["spring-boot", "dotnet", "laravel", "fastapi", "django", "rust"] as const satisfies readonly ServiceRuntime[];
export type BackendRuntime = (typeof BACKEND_RUNTIMES)[number];
/** The permanent default backend runtime. */
export const DEFAULT_BACKEND_RUNTIME: BackendRuntime = "spring-boot";

export interface RuntimeFacts {
  id: ServiceRuntime;
  language: "TypeScript" | "Java" | "C#" | "PHP" | "Python" | "Rust";
  framework: string;
  /** readiness path a generated project serves (the workspace declaration can override it) */
  health: string;
  /** the service applies its endpoint prefix itself (pso.service.prefix / PSO_SERVICE_PREFIX); the orchestrator forwards to it */
  appliesPrefix: boolean;
  /** structures the files of a project of this runtime can follow ("native": the framework's own layout, nothing to declare) */
  structures: readonly string[];
  /** the unprivileged user its production image runs as */
  containerUser: string;
  /** how long its container may take to become healthy */
  startPeriod: string;
  limits: { memory: string; cpus: string };
  /** consumers of Dispatch run in a separate worker process of the same image (request-per-process frameworks) */
  dispatchWorker: boolean;
  /** the ecosystem's package manager / distribution mechanism of the PSO development kit */
  packages: "npm" | "maven" | "nuget" | "composer" | "python" | "cargo";
  /** not stable yet: `pso create` asks for --experimental, and the runtime may lack capabilities the others have */
  experimental?: true;
}

export const RUNTIMES: Readonly<Record<ServiceRuntime, RuntimeFacts>> = {
  node: { id: "node", language: "TypeScript", framework: "PSO orchestrator (Node.js)", health: "/health/ready", appliesPrefix: false, structures: ["modular", "legacy"], containerUser: "1000:1000", startPeriod: "15s", limits: { memory: "384m", cpus: "1.0" }, dispatchWorker: false, packages: "npm" },
  "spring-boot": { id: "spring-boot", language: "Java", framework: "Spring Boot", health: "/actuator/health", appliesPrefix: true, structures: ["layered", "legacy"], containerUser: "10001:10001", startPeriod: "60s", limits: { memory: "768m", cpus: "1.0" }, dispatchWorker: false, packages: "maven" },
  dotnet: { id: "dotnet", language: "C#", framework: "ASP.NET Core", health: "/health/ready", appliesPrefix: true, structures: ["native"], containerUser: "10001:10001", startPeriod: "30s", limits: { memory: "512m", cpus: "1.0" }, dispatchWorker: false, packages: "nuget" },
  laravel: { id: "laravel", language: "PHP", framework: "Laravel", health: "/health/ready", appliesPrefix: true, structures: ["native"], containerUser: "10001:10001", startPeriod: "30s", limits: { memory: "384m", cpus: "1.0" }, dispatchWorker: true, packages: "composer" },
  fastapi: { id: "fastapi", language: "Python", framework: "FastAPI", health: "/health/ready", appliesPrefix: true, structures: ["native"], containerUser: "10001:10001", startPeriod: "30s", limits: { memory: "384m", cpus: "1.0" }, dispatchWorker: false, packages: "python" },
  django: { id: "django", language: "Python", framework: "Django", health: "/health/ready", appliesPrefix: true, structures: ["native"], containerUser: "10001:10001", startPeriod: "30s", limits: { memory: "384m", cpus: "1.0" }, dispatchWorker: true, packages: "python" },
  rust: { id: "rust", language: "Rust", framework: "PSO for Rust", health: "/health/ready", appliesPrefix: true, structures: ["native"], containerUser: "10001:10001", startPeriod: "20s", limits: { memory: "128m", cpus: "1.0" }, dispatchWorker: false, packages: "cargo", experimental: true },
};

export const isServiceRuntime = (v: unknown): v is ServiceRuntime => typeof v === "string" && (SERVICE_RUNTIMES as readonly string[]).includes(v);
export const isBackendRuntime = (v: unknown): v is BackendRuntime => typeof v === "string" && (BACKEND_RUNTIMES as readonly string[]).includes(v);
export const runtimeFacts = (r: ServiceRuntime): RuntimeFacts => RUNTIMES[r];
/** The runtimes `pso create` offers only with --experimental. */
export const EXPERIMENTAL_RUNTIMES: readonly ServiceRuntime[] = SERVICE_RUNTIMES.filter((r) => RUNTIMES[r].experimental === true);
export const isExperimentalRuntime = (r: ServiceRuntime): boolean => RUNTIMES[r].experimental === true;

export const FRONTEND_FRAMEWORKS = ["react", "angular", "vue"] as const;
export type FrontendFramework = (typeof FRONTEND_FRAMEWORKS)[number];
/** The default frontend framework; a frontend declaration without `framework` is a React project (every 0.2 workspace). */
export const DEFAULT_FRONTEND_FRAMEWORK: FrontendFramework = "react";
export const isFrontendFramework = (v: unknown): v is FrontendFramework => typeof v === "string" && (FRONTEND_FRAMEWORKS as readonly string[]).includes(v);
/** The framework of a declared frontend project (absent = react). */
export const frameworkOf = (f: { framework?: FrontendFramework | undefined }): FrontendFramework => f.framework ?? DEFAULT_FRONTEND_FRAMEWORK;
