#!/usr/bin/env node
// The parts of an orchestrator that do not depend on its web framework are the same text in @pso/nestjs and @pso/fastify. The first is the
// source; this writes the second (`--check` only compares). They are two copies, not a third package, so a project created before Fastify
// needs nothing new to install.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..", "..");
export const SHARED = ["components", "context", "messaging", "relay", "start-error", "uploads", "upstream"];
export const translate = (text) => text.replace(/\r\n/g, "\n").replaceAll("NestUpstreamClient", "FastifyUpstreamClient").replaceAll("Nest's pipeline", "the pipeline").replaceAll("NestJS", "Fastify");
export function drift() {
  return SHARED.filter((f) => translate(readFileSync(join(root, "packages/nestjs/src", `${f}.ts`), "utf8")) !== (() => { try { return readFileSync(join(root, "packages/fastify/src", `${f}.ts`), "utf8").replace(/\r\n/g, "\n"); } catch { return ""; } })());
}
if (process.argv[1] && import.meta.filename === (await import("node:fs")).realpathSync(process.argv[1])) {
  const changed = drift();
  if (process.argv.includes("--check")) { if (changed.length) { console.error(`packages/fastify/src differs from packages/nestjs/src: ${changed.join(", ")} (node support/scripts/sync-orchestrators.mjs)`); process.exit(1); } }
  else for (const f of changed) { writeFileSync(join(root, "packages/fastify/src", `${f}.ts`), translate(readFileSync(join(root, "packages/nestjs/src", `${f}.ts`), "utf8"))); console.log(`written: ${f}.ts`); }
}
