import { kubernetesSuite } from "./orchestrator-kubernetes-suite.ts";

await kubernetesSuite({ framework: "fastify", create: ["--runtime", "fastify"] });
