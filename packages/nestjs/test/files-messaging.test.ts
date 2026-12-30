import { UpstreamClient } from "@pso/http";
import { createTestOrchestrator } from "@pso/nestjs/testing";
import { filesAndMessagingSuite } from "../../cli/test/orchestrator-files-messaging-suite.ts";
import { appOf } from "./fixture.ts";

filesAndMessagingSuite({ framework: "nestjs", create: createTestOrchestrator as never, appOf, UpstreamClient });
