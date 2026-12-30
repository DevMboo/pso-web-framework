import { kubernetesSuite } from "./orchestrator-kubernetes-suite.ts";

// The default orchestrator: no --runtime.
await kubernetesSuite({ framework: "nestjs" });
