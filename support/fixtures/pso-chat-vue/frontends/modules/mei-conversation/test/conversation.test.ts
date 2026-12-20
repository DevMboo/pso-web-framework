import { test } from "node:test";
import assert from "node:assert/strict";
import { readDecl } from "@pso/frontend/node";
import { validateMei, validateRoutes } from "@pso/frontend";
import { conversationService } from "../src/services/conversation.service.ts";

const dir = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

test("MEI.pso.ts and ROUTES.pso.ts are valid declarations", () => {
  const m = readDecl(`${dir}MEI.pso.ts`, "defineMEI"); assert.deepEqual(m.diagnostics, []);
  assert.deepEqual(validateMei(m.value).filter((x) => x.severity === "error"), []);
  const r = readDecl(`${dir}ROUTES.pso.ts`, "defineFrontendRoutes"); assert.deepEqual(r.diagnostics, []);
  assert.deepEqual(validateRoutes(r.value), []);
});

test("the service talks to the orchestrator's chat paths only and encodes the room", async () => {
  const calls: string[] = [];
  const api = {
    get: async (p: string) => { calls.push(`GET ${p}`); return { items: [] }; },
    post: async (p: string, body: unknown) => { calls.push(`POST ${p} ${JSON.stringify(body)}`); return {}; },
  } as never;
  const s = conversationService(api);
  await s.history("a/b c"); await s.send("general", "hi");
  assert.deepEqual(calls, ["GET /chat/rooms/a%2Fb%20c/messages", 'POST /chat/rooms/general/messages {"text":"hi"}']);
});
