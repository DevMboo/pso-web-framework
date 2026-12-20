import { test } from "node:test";
import assert from "node:assert/strict";
import { readDecl } from "@pso/frontend/node";
import { validateMei, validateRoutes } from "@pso/frontend";
import { roomsService } from "../src/services/rooms.service.ts";

const dir = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

test("MEI.pso.ts and ROUTES.pso.ts are valid declarations", () => {
  const m = readDecl(`${dir}MEI.pso.ts`, "defineMEI"); assert.deepEqual(m.diagnostics, []);
  assert.deepEqual(validateMei(m.value).filter((x) => x.severity === "error"), []);
  const r = readDecl(`${dir}ROUTES.pso.ts`, "defineFrontendRoutes"); assert.deepEqual(r.diagnostics, []);
  assert.deepEqual(validateRoutes(r.value), []);
});

test("the service calls the orchestrator's chat path only and returns the rooms", async () => {
  const calls: string[] = [];
  const api = { get: async (p: string) => { calls.push(p); return { items: [{ id: "general", name: "General", topic: "" }] }; } } as never;
  assert.deepEqual((await roomsService(api).findAll()).map((r) => r.id), ["general"]);
  assert.deepEqual(calls, ["/chat/rooms"]);
});
