import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { feiConfig, meiConfig } from "../src/node.ts";

/**
 * Pentest J08: the shell code a MEI bundles reads __PSO_ALLOW_DEV_TOKEN__. Left undefined by the build, it became a lookup of a page
 * global, which an injected element (<a id="__PSO_ALLOW_DEV_TOKEN__">, DOM clobbering) makes truthy. Every build replaces it with a
 * literal: false in production, true in development, the same rule for the shell and for each microfrontend.
 */
const frontend = join(import.meta.dirname, "..", "..", "..", "support", "fixtures", "pso-commerce", "frontend");
const ready = existsSync(join(frontend, "mei-catalog", "node_modules")) && existsSync(join(frontend, "fei-commerce", "node_modules"));

const allowDevToken = async (config: typeof feiConfig, dir: string, mode: string, extra: Record<string, string> = {}): Promise<unknown> => {
  const c = await config(dir, { env: { ...process.env, NODE_ENV: mode, PSO_FRONTEND_MODE: mode, PSO_ALLOW_DEV_TOKEN: "", ...extra } });
  const cfg = (Array.isArray(c) ? c[0] : c) as { plugins: Array<{ constructor: { name: string }; _args?: Array<Record<string, unknown>> }> };
  const define = cfg.plugins.find((p) => p?.constructor?.name === "DefinePlugin");
  return define?._args?.[0]?.["__PSO_ALLOW_DEV_TOKEN__"];
};

test("__PSO_ALLOW_DEV_TOKEN__ is a build-time literal in the shell and in every microfrontend (never a page global)", { skip: !ready && "the pso-commerce frontend dependencies are not installed" }, async () => {
  for (const [config, dir] of [[feiConfig, join(frontend, "fei-commerce")], [meiConfig, join(frontend, "mei-catalog")]] as const) {
    assert.equal(await allowDevToken(config, dir, "production"), "false", `${dir}: production`);
    assert.equal(await allowDevToken(config, dir, "development"), "true", `${dir}: development`);
    assert.equal(await allowDevToken(config, dir, "production", { PSO_ALLOW_DEV_TOKEN: "1" }), "true", `${dir}: a validation build (--allow-dev-token)`);
  }
});
