import type { Topology } from "@pso/infra";
import { join } from "node:path";
import { orchestratorsOf, type ServiceDecl, type WorkspaceConfig } from "@pso/core";
import type { LoadedFrontends } from "@pso/frontend/node";
import { CliError } from "./fsx.ts";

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
