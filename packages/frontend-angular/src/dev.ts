import type { MeiModuleExport } from "@pso/frontend";
import { startStandaloneHost, type StandaloneOptions } from "@pso/frontend-client/dev";

/** Standalone development host for an Angular MEI (`pso frontend:dev --standalone`): the framework-neutral host of @pso/frontend-client. */
export function startStandalone(mei: MeiModuleExport, o: StandaloneOptions = {}): Promise<void> { return startStandaloneHost(mei, o); }
