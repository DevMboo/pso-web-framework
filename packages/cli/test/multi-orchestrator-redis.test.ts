import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import Redis from "ioredis";
import type { WorkspaceConfig } from "@pso/core";
import { createPsoChannels } from "@pso/channels/client";
import { startDev } from "../src/dev.ts";
import { launch, sleep, until, SCOPES } from "./channels-fixture.ts";
import { orchestratorNodeModules, unusedPort } from "./helpers.ts";
// @ts-expect-error plain ESM script shared with the other dispatch tests
import { ownedBroker, dockerAvailable } from "../../../support/scripts/dispatch-brokers.mjs";

/**
 * Two orchestrators of one workspace on ONE real Redis, with the same channels and the same routes (the worst case), started by `pso dev`:
 * a browser of one never receives an event of the other, and the traffic of one never uses the rate-limit budget of the other. The second
 * run gives both the same names on purpose: there they do mix, which shows that the first run could have failed.
 */
test("two orchestrators sharing a real Redis do not mix events or rate-limit counters", { skip: dockerAvailable() ? false : "Docker is not available", timeout: 300_000 }, async () => {
  const redis = await ownedBroker("redis") as { url: string; remove(): void };
  const seed = await launch(); seed.child.kill();
  const second = join(seed.g.root, "backoffice-copy");
  cpSync(seed.g.gw, second, { recursive: true, filter: (p) => !/[\\/]node_modules/.test(p.slice(seed.g.gw.length)) });
  symlinkSync(orchestratorNodeModules(), join(second, "node_modules"), "junction");
  const admin = new Redis(redis.url);
  const LIMIT = 40;

  /** Starts both, publishes once from each, spends the whole budget of gateway, and reports what each side saw. */
  const run = async (extra: Record<string, string>) => {
    await admin.flushall();
    const orch = async (name: string, path: string) => ({ name, path, runtime: "node" as const, role: "orchestrator" as const, port: await unusedPort(), health: "/health/live", dev: { command: [process.execPath, "dist/main.js"] } });
    const config: WorkspaceConfig = { schemaVersion: 1, name: "shop", services: [await orch("gateway", seed.g.gw.slice(seed.g.root.length + 1).replace(/\\/g, "/")), await orch("backoffice", "backoffice-copy")] };
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "PSO_ENV"));
    const session = await startDev({ root: seed.g.root, config, devIdentity: false, readyTimeoutMs: 60_000, log: () => undefined, env: { ...env,
      PSO_JWT_ISSUER: "https://idp.test", PSO_JWT_AUDIENCE: "pso-api", PSO_JWT_PUBLIC_KEY_FILE: seed.pub, PSO_JWT_ALGORITHMS: "ES256",
      PSO_CHANNELS_TRUSTED_SOURCES: "gateway,backoffice", // Channels also refuses an event of an unknown source; both are accepted here, so only the names separate them
      PSO_CHANNELS_BUS: "redis", PSO_CHANNELS_REDIS_URL: redis.url, RATE_LIMIT_PROVIDER: "redis", RATE_LIMIT_REDIS_URL: redis.url, RATE_LIMIT_PER_MINUTE: String(LIMIT), ...extra } });
    const url = (i: number, p: string, proto = "http") => `${proto}://127.0.0.1:${config.services[i]!.port}${p}`;
    const got: string[][] = [[], []], ready = [false, false], clients: Array<{ close(): void }> = [];
    try {
      const alice = await seed.token("alice", SCOPES), writer = await seed.token("writer", "candidate:write");
      for (const i of [0, 1]) {
        const c = createPsoChannels({ url: url(i, "/channels", "ws"), getToken: () => alice }); clients.push(c);
        c.subscribe("candidate.c1", { onEvent: (e) => { got[i]!.push((e.payload as { status: string }).status); }, onSubscribed: (x) => { ready[i] = x; } });
      }
      await until(() => ready[0]! && ready[1]!);
      const topics = (await admin.pubsub("CHANNELS")).sort() as string[];
      for (const [i, status] of [[0, "HIRED"], [1, "REJECTED"]] as const) {
        const r = await fetch(url(i, "/recruitment/candidates/c1/status"), { method: "POST", headers: { authorization: `Bearer ${writer}`, "content-type": "application/json" }, body: JSON.stringify({ status }) });
        assert.equal(r.status, 201, await r.clone().text());
      }
      await until(() => got[0]!.includes("HIRED") && got[1]!.includes("REJECTED"));
      await sleep(700); // time for a wrong delivery to arrive
      const hit = async (i: number, n: number) => (await Promise.all(Array.from({ length: n }, () => fetch(url(i, "/recruitment/candidates/c1/status"), { method: "POST" }).then((r) => r.status))));
      const drained = await hit(0, LIMIT * 2);
      assert.ok(drained.includes(429), "the budget of gateway is spent");
      const other = await hit(1, 10);
      return { got, topics, other, keys: await admin.keys("*") };
    } finally { for (const c of clients) c.close(); await session.stop(); }
  };

  try {
    const isolated = await run({});
    assert.deepEqual(isolated.got, [["HIRED"], ["REJECTED"]], "each browser receives only the events of its own orchestrator");
    assert.deepEqual(isolated.topics, ["pso:channels:backoffice:events", "pso:channels:events"]);
    assert.ok(isolated.other.every((s) => s === 401), `backoffice still has its own budget: ${isolated.other}`);
    assert.ok(isolated.keys.some((k) => k.startsWith("pso:rl:backoffice:")) && isolated.keys.some((k) => k.startsWith("pso:rl:") && !k.startsWith("pso:rl:backoffice:")), isolated.keys.join(", "));

    const mixed = await run({ PSO_CHANNELS_REDIS_PREFIX: "same", RATE_LIMIT_PREFIX: "same:" });
    assert.deepEqual(mixed.got.map((x) => [...x].sort()), [["HIRED", "REJECTED"], ["HIRED", "REJECTED"]], `with one name they do mix (topics ${mixed.topics})`);
    assert.ok(mixed.other.includes(429), `with one name they share the budget: ${mixed.other}`);
  } finally { admin.disconnect(); redis.remove(); rmSync(join(second, "node_modules"), { force: true }); }
});
