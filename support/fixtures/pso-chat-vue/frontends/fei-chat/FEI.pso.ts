import { defineFEI } from "@pso/frontend";

// The application shell (Vue). This file is DATA (it is read, never executed): literals only.
//   - register microfrontends with `pso fei:register <name>`: they may be written with React, Angular or Vue
//   - the orchestrator is the only backend this application (and its microfrontends) may call
export default defineFEI({
  name: "fei-chat",

  framework: "vue",

  server: { port: 4200 },

  orchestrator: { service: "gateway", basePath: "/api" },

  security: { authentication: "jwt", session: "centralized", loginPath: "/login" },

  // navigation pipeline, in execution order. "authentication" and "authorization" are mandatory while authentication is "jwt".
  // Add your own with `pso make:middleware <name> --service fei-chat` and list its name here.
  middlewares: ["authentication", "authorization", "session", "context", "telemetry"],

  locale: { default: "en", supported: ["en"] },

  microfrontends: [
    {
      name: "mei-rooms",
      path: "/rooms",
      title: "Rooms",
      icon: "compass",
      scopes: ["chat:read"],
      loading: "lazy",
    },
    {
      name: "mei-conversation",
      path: "/conversation",
      title: "Conversation",
      icon: "file",
      scopes: ["chat:read"],
      loading: "lazy",
    },
  ],
});
