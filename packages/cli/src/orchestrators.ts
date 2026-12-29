import type { Topology } from "@pso/infra";
import { join, resolve, sep } from "node:path";
import { findWorkspaceRoot, loadWorkspace, orchestratorRuntimeOf, ORCHESTRATORS, orchestratorsOf, type ServiceDecl, type WorkspaceConfig } from "@pso/core";
import type { LoadedFrontends } from "@pso/frontend/node";
import { CliError } from "./fsx.ts";
import { orchestratorRuntimeAt } from "./project-structure.ts";

/**
 * A workspace may declare several orchestrators (0.3.2). A command that reads covers all of them; a command that writes in ONE never
 * guesses which: the only one, or the one the developer names with --orchestrator.
 */
export function pickOrchestrator(config: WorkspaceConfig, name?: string): ServiceDecl {
  const all = orchestratorsOf(config);
  if (!all.length) throw new CliError("This workspace has no orchestrator", "Run `pso create orchestrator <name>` first");
  const known = all.map((s) => s.name).join(", ");
  if (name !== undefined) {
    const s = all.find((x) => x.name === name);
    if (!s) throw new CliError(`"${name}" is not an orchestrator of this workspace`, `Known: ${known}`);
    return s;
  }
  if (all.length > 1) throw new CliError(`This workspace has ${all.length} orchestrators: say which one with --orchestrator=<name>`, `Known: ${known}`);
  return all[0]!;
}

/** The orchestrators a reading command covers: the one named, else all of them (at least one). */
export function selectOrchestrators(config: WorkspaceConfig, name?: string): ServiceDecl[] {
  const all = orchestratorsOf(config);
  return name !== undefined || !all.length ? [pickOrchestrator(config, name)] : all;
}

/** Commands about Channels and Dispatch in one project. "channels:contracts" always concerns an orchestrator, even run from the root. */
const MESSAGING: ReadonlySet<string> = new Set(["channels:contracts", "channels:enable", "channels:validate", "make:channel", "dispatch:install", "make:dispatch-event", "make:dispatch-handler"]);

/**
 * Refuses a command that has nothing to offer the orchestrator it is about, before it writes anything. The orchestrator is the one the
 * options name, else the project of the current directory, else (for a command that always concerns one) the only one of the workspace.
 */
export function refuseWithoutMessaging(command: string, ctx: { cwd: string; flags: Readonly<Record<string, unknown>> }): void {
  if (!MESSAGING.has(command)) return;
  const root = findWorkspaceRoot(ctx.cwd);
  let config: WorkspaceConfig | undefined;
  try { config = root ? loadWorkspace(root).config : undefined; } catch { return; /* reported by the command */ }
  const named = [ctx.flags["orchestrator"], ctx.flags["service"]].filter((x): x is string => typeof x === "string");
  const all = config ? orchestratorsOf(config) : [], hit = (s: ServiceDecl): boolean => !ORCHESTRATORS[orchestratorRuntimeOf(s)].messaging;
  let target = all.find((s) => named.includes(s.name) && hit(s));
  if (!target && !named.length && command === "channels:contracts" && all.length > 0 && all.every(hit)) target = all[0];
  if (!target && !named.length && root) {
    const here = resolve(ctx.cwd);
    target = all.find((s) => { const d = resolve(orchestratorDir(root, s)); return hit(s) && (here === d || here.startsWith(d + sep)); });
  }
  const name = target?.name ?? (!root && !ORCHESTRATORS[orchestratorRuntimeAt(ctx.cwd)].messaging ? "this project" : undefined);
  if (!name) return;
  const framework = ORCHESTRATORS[target ? orchestratorRuntimeOf(target) : orchestratorRuntimeAt(ctx.cwd)].framework;
  throw new CliError(`pso ${command} is not available for a ${framework} orchestrator yet (${name})`, "Nothing was changed. An orchestrator created with --runtime pso has it");
}

export const orchestratorDir = (root: string, s: ServiceDecl): string => join(root, ...s.path.split("/"));

/**
 * The orchestrator each frontend project talks to, by project name, from its own declaration (FEI.pso.ts / MEI.pso.ts
 * orchestrator.service). With a single orchestrator it is always that one; with several, a project that names none of them is left out
 * (`pso frontend:validate` reports it).
 */
export function projectOrchestrators(config: WorkspaceConfig, loaded: LoadedFrontends): Map<string, ServiceDecl> {
  const all = orchestratorsOf(config);
  const out = new Map<string, ServiceDecl>();
  if (all.length === 1) { for (const f of config.frontends ?? []) out.set(f.name, all[0]!); return out; }
  for (const p of [...loaded.feis, ...loaded.meis]) { const o = all.find((s) => s.name === p.definition.orchestrator?.service); if (o) out.set(p.project.name, o); }
  return out;
}

/** The public API address of every orchestrator of an environment, the primary first (the API host alone when there is no orchestrator). */
export function publicApis(t: Pick<Topology, "api" | "orchestrators">): Array<{ orchestrator: string | null; host: string; origin: string }> {
  const all = t.orchestrators.flatMap((o) => (o.api ? [{ orchestrator: o.name, host: o.api.host, origin: o.api.origin }] : []));
  return all.length ? all : [{ orchestrator: null, host: t.api.host, origin: t.api.origin }];
}
