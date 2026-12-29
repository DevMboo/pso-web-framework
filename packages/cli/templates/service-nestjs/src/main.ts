import { join } from "node:path";
import { startService } from "@pso/nestjs";
import { modules } from "./modules";

// PSO starts the NestJS application: configuration (PSO_*), migrations, token checks, the prefix, health checks and shutdown
void startService({ modules, projectDir: join(__dirname, "..") });
