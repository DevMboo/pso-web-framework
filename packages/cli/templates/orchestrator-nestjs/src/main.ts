import { startOrchestrator } from "@pso/nestjs";

// An endpoint exists only if a module's ROUTES.pso.ts declares it, the module is valid (MODULE.pso.ts) and the controller action matches.
// startOrchestrator checks that, builds the NestJS application, listens, and stops cleanly on SIGINT / SIGTERM.
void startOrchestrator({ appDir: __dirname, port: {{port}} });
