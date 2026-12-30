import { UpstreamClient } from "@pso/http";
import { createTestOrchestrator } from "@pso/fastify/testing";
import { filesAndMessagingSuite } from "../../cli/test/orchestrator-files-messaging-suite.ts";
import { appOf } from "./fixture.ts";

filesAndMessagingSuite({ framework: "fastify", create: createTestOrchestrator as never, appOf, UpstreamClient });
