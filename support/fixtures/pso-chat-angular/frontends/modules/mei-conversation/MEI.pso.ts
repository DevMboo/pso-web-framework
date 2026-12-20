import { defineMEI } from "@pso/frontend";

// A microfrontend (Angular): one business domain, built, tested and released on its own. This file is DATA (literals only).
//   - the FEI that hosts it must register it (`pso fei:register conversation`); the relation is validated in both directions
//   - it talks to the backend only through the orchestrator, using the `api` of injectPsoContext()
export default defineMEI({
  name: "mei-conversation",

  framework: "angular",

  host: "fei-chat",

  server: { port: 9001 },

  orchestrator: { service: "gateway" },

  expose: { module: "./src/module.ts" },

  security: {
    inheritFromHost: true,
    scopes: ["chat:read"],
  },
});
