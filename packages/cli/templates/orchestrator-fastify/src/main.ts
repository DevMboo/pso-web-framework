import { startOrchestrator } from "@pso/fastify";

// An endpoint exists only if a module's ROUTES.pso.ts declares it, the module is valid (MODULE.pso.ts) and the controller action matches.
// startOrchestrator checks that, builds the Fastify application, listens, and stops cleanly on SIGINT / SIGTERM.
// Fastify plugins and hooks: startOrchestrator({ ..., configure: async (app) => { await app.register(plugin); } }). They cannot open a route.
void startOrchestrator({ appDir: __dirname, port: {{port}} });
