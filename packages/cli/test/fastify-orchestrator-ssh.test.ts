import { serverSuite } from "./orchestrator-server-suite.ts";

await serverSuite({ framework: "fastify", create: ["--runtime", "fastify"], testPackage: "@pso/testing" });
