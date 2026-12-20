import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devRuntimeConfig } from "../src/node.ts";
import type { FeiDefinition } from "../src/contracts.ts";

const mei = (name: string, port: number) => `import { defineMEI } from "@pso/frontend";\nexport default defineMEI({ name: "${name}", framework: "vue", host: "fei-chat", server: { port: ${port} }, orchestrator: { service: "gateway" }, expose: { module: "./src/module.ts" }, security: { inheritFromHost: true, scopes: [] } });\n`;
const fei = (names: string[]) => ({ name: "fei-chat", framework: "vue", orchestrator: { service: "gateway", basePath: "/api" }, microfrontends: names.map((n) => ({ name: n, path: `/${n}` })) }) as unknown as FeiDefinition;
const put = (dir: string, text: string) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "MEI.pso.ts"), text); };

test("pso frontend:dev gives the shell the MEIs of the standard layout (frontends/modules/mei-*)", () => {
  const root = mkdtempSync(join(tmpdir(), "pso-devcfg-"));
  const feiDir = join(root, "frontends", "fei-chat");
  mkdirSync(feiDir, { recursive: true });
  put(join(root, "frontends", "modules", "mei-rooms"), mei("mei-rooms", 9000));
  put(join(root, "frontends", "modules", "mei-conversation"), mei("mei-conversation", 9001));
  const cfg = devRuntimeConfig(feiDir, fei(["mei-rooms", "mei-conversation", "mei-unknown"]));
  assert.deepEqual(cfg.remotes, { "mei-rooms": { devEntry: "http://localhost:9000/remoteEntry.js" }, "mei-conversation": { devEntry: "http://localhost:9001/remoteEntry.js" } });
});

test("the projects of pso.workspace.json are found wherever they are, and the flat layout still works", () => {
  const root = mkdtempSync(join(tmpdir(), "pso-devcfg-"));
  const feiDir = join(root, "web", "shell");
  mkdirSync(feiDir, { recursive: true });
  put(join(root, "elsewhere", "rooms"), mei("mei-rooms", 9100));
  put(join(root, "web", "mei-flat"), mei("mei-flat", 9200)); // beside the FEI: the 0.1/0.2 layout
  writeFileSync(join(root, "pso.workspace.json"), JSON.stringify({ schemaVersion: 1, name: "x", services: [], frontends: [{ name: "mei-rooms", kind: "mei", path: "elsewhere/rooms" }] }));
  const cfg = devRuntimeConfig(feiDir, fei(["mei-rooms", "mei-flat"]));
  assert.deepEqual(Object.keys(cfg.remotes).sort(), ["mei-flat", "mei-rooms"]);
  assert.equal(cfg.remotes["mei-rooms"]!.devEntry, "http://localhost:9100/remoteEntry.js");
});

test("the favicon of a FEI is anchored at the base path, so nested routes do not ask for <route>/favicon.svg", async () => {
  const { feiIndexHtml } = await import("../src/node.ts");
  const dir = mkdtempSync(join(tmpdir(), "pso-index-"));
  writeFileSync(join(dir, "index.html"), '<head><link rel="icon" type="image/svg+xml" href="favicon.svg" /><link rel="icon" href="./x.ico"><link rel="icon" href="https://cdn.example/x.svg"><link rel="stylesheet" href="a.css"></head>');
  const html = feiIndexHtml(dir, "/");
  assert.ok(html.includes('href="/favicon.svg"') && html.includes('href="/x.ico"'));
  assert.ok(html.includes('href="https://cdn.example/x.svg"') && html.includes('href="a.css"'), "absolute icons and other links are left alone");
  assert.ok(feiIndexHtml(dir, "/commerce/").includes('href="/commerce/favicon.svg"'));
});
