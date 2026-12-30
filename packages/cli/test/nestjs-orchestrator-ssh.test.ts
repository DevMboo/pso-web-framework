import { serverSuite } from "./orchestrator-server-suite.ts";

// The default orchestrator: no --runtime.
await serverSuite({ framework: "nestjs", testPackage: "@nestjs/testing" });
