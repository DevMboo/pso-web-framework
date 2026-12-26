// Runs INSIDE the Linux container: prints the blockers of a shell's plan. Arguments: <agent home> [staticRoot].
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { AgentState, AuditLog, P } from "/app/deploy/dist/agent/state.js";
import { Auth } from "/app/deploy/dist/agent/auth.js";
import { Engine } from "/app/deploy/dist/agent/engine.js";

const [home, staticRoot] = process.argv.slice(2);
process.env.PSO_AGENT_HOME = home;
const state = new AgentState(home);
Auth.provision(state, "development", { emitToken: false, environment: "testing" });
const engine = new Engine(state, new AuditLog(home));
if (staticRoot) engine.policy.staticRoot = staticRoot;
const uploadId = "u1234567"; mkdirSync(join(P.incoming(home), uploadId), { recursive: true });
writeFileSync(join(P.incoming(home), uploadId, "artifact.tgz"), "x");
const plan = engine.propose({
  name: "shop-fei", environment: "testing", connection: { provider: "ssh", credentials: "x" }, source: { provider: "artifact", path: "x" },
  services: [{ name: "fei", runtime: "static", static: { site: "shop", kind: "fei", basePath: "/shop/", probe: { port: 8080 } } }],
  strategy: { type: "static", proxy: "nginx" }, proxy: { nginx: { listen: { http: 8080 } } },
}, undefined, { clientId: "c1", name: "alice", role: "superadmin" }, { uploadId, sha256: createHash("sha256").update("x").digest("hex"), size: 1 });
console.log(JSON.stringify(plan.blockers));
