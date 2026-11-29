import { defineMEI } from "@pso/frontend";

// A microfrontend (Vue): one business domain, built, tested and released on its own. This file is DATA (literals only).
//   - the FEI that hosts it must register it (`pso fei:register {{domain}}`); the relation is validated in both directions
//   - it talks to the backend only through the orchestrator, using the `api` of usePsoContext()
export default defineMEI({
  name: "{{name}}",

  framework: "vue",

  host: "{{host}}",

  server: { port: {{port}} },

  orchestrator: { service: "{{orchestrator}}" },

  expose: { module: "./src/module.ts" },

  security: {
    inheritFromHost: true,
    scopes: ["{{domain}}:read"],
  },
});
