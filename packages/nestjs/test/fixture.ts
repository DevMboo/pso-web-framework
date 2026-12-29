import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";

const repo = resolve(import.meta.dirname, "..", "..", "..");
export interface AppFixture { appDir: string; projectDir: string; remove(): void }

/** An orchestrator project written and compiled as `pso build` does it: real decorators, real CommonJS files, real node_modules. */
export function appOf(sources: Record<string, string>, config: object = {}): AppFixture {
  const projectDir = mkdtempSync(join(tmpdir(), "pso-nest-")), appDir = join(projectDir, "dist");
  symlinkSync(join(repo, "node_modules"), join(projectDir, "node_modules"), "junction");
  writeFileSync(join(projectDir, "package.json"), JSON.stringify({ name: "shop-api", private: true }));
  writeFileSync(join(projectDir, "pso.config.json"), JSON.stringify(config));
  for (const [rel, text] of Object.entries(sources)) {
    const out = join(appDir, rel.replace(/\.ts$/, ".js"));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, experimentalDecorators: true, emitDecoratorMetadata: true, esModuleInterop: true } }).outputText);
  }
  return { appDir, projectDir, remove: () => rmSync(projectDir, { recursive: true, force: true, maxRetries: 5 }) };
}

const guard = `import { JwtGuard } from "@pso/security"; export default JwtGuard.create();`;
const read = `security: { guard: "jwt", scopes: ["items:read"] }`, write = `security: { guard: "jwt", scopes: ["items:write"] }`;

export const ITEMS: Record<string, string> = {
  ".app/guards/jwt.guard.ts": guard,
  ".app/middlewares/stamp.middleware.ts": `export default (req: any, res: any) => { res.setHeader("x-stamp", "1"); if (req.headers["x-stop"]) { res.writeHead(202); res.end("stopped"); } };`,
  ".app/filters/teapot.filter.ts": `export default (e: any, _req: any, res: any) => { if (e.message !== "teapot") return false; res.writeHead(418); res.end(); return true; };`,
  ".app/interceptors/wrap.interceptor.ts": `export default async (_c: any, next: any) => ({ wrapped: await next() });`,
  "modules/items/dto/item.request.ts": `import { Dto, Required, StringField, MinLength, IntegerField, Optional } from "@pso/http";
@Dto() export class ItemRequest { @Required() @StringField() @MinLength(3) sku!: string; @Optional() @IntegerField() stock?: number }`,
  "modules/items/services/items.service.ts": `import { Injectable } from "@nestjs/common"; import { UpstreamClient } from "@pso/http";
@Injectable() export class ItemsService { ready = false; constructor(private readonly client: UpstreamClient) {}
  onReady() { this.ready = true; } onShutdown() { (globalThis as any).itemsClosed = true; }
  level(id: string) { return this.client.get("stock", "/levels/:id", { params: { id }, credentials: "caller" }); }
  other() { return this.client.get("billing", "/x"); } }`,
  "modules/items/controllers/items.controller.ts": `import { Body, Controller, Delete, Get, NotFoundException, Param, Post, Query } from "@nestjs/common";
import { HttpError, noContent, created } from "@pso/http"; import { check, uuid, relay, CurrentPrincipal } from "@pso/nestjs"; import type { Principal } from "@pso/security";
import { ItemRequest } from "../dto/item.request"; import { ItemsService } from "../services/items.service";
@Controller("items") export class ItemsController { constructor(private readonly items: ItemsService) {}
  @Get(":id") find(@Param("id", uuid()) id: string) {
    if (id.startsWith("0")) throw new NotFoundException("item " + id + " does not exist");
    if (id.startsWith("1")) throw new HttpError(409, "conflict", { detail: "it changed" });
    if (id.startsWith("2")) throw new Error("password=hunter2 leaked by a bug");
    return { id }; }
  @Get("open") open() { return { open: true, ready: this.items.ready }; }
  @Get("nothing") nothing() {}
  @Get("hidden") hidden() { return "never declared in ROUTES.pso.ts"; }
  @Get("mine") mine(@CurrentPrincipal() p: Principal | undefined) { return { subject: p?.subject }; }
  @Get("teapot") teapot() { throw new Error("teapot"); }
  @Get("wrapped") wrapped() { return 1; }
  @Get("slow") async slow() { await new Promise((r) => setTimeout(r, 400)); return { done: true }; }
  @Get("versioned") versioned() { return { v: 2 }; }
  @Get("remote/:id") remote(@Param("id") id: string) { return this.items.level(id); }
  @Get("relayed/:id") relayed(@Param("id") id: string, @Query() query: Record<string, unknown>) { return relay((this.items as any).client, "stock", "GET", "/levels/:id", { params: { id }, query, credentials: "caller" }); }
  @Get("undeclared") undeclared() { return this.items.other(); }
  @Get() list(@Query("page", check({ type: "integer", min: 0, default: 0 })) page: number) { return { page }; }
  @Post() create(@Body() body: ItemRequest) { return body; }
  @Post("made") made(@Body() body: ItemRequest) { return created(body, "/items/1"); }
  @Delete(":id") remove() { return noContent(); } }`,
  "modules/items/MODULE.pso.ts": `import { defineModule } from "@pso/core"; import routes from "./routes/ROUTES.pso"; import { ItemsController } from "./controllers/items.controller"; import { ItemsService } from "./services/items.service";
export default defineModule({ name: "items", controllers: [ItemsController], providers: [ItemsService], imports: [], exports: [], routes });`,
  "modules/items/routes/ROUTES.pso.ts": `import { defineRoutes } from "@pso/http"; import { ItemsController as c } from "../controllers/items.controller";
export default defineRoutes({ routes: [
  { method: "GET", path: "/items/:id", controller: c, action: "find", ${read} },
  { method: "GET", path: "/items", controller: c, action: "list", ${read} },
  { method: "GET", path: "/items/open", controller: c, action: "open", security: { public: true } },
  { method: "GET", path: "/items/nothing", controller: c, action: "nothing", security: { public: true }, middleware: ["stamp"] },
  { method: "GET", path: "/items/mine", controller: c, action: "mine", security: { guard: "jwt" } },
  { method: "GET", path: "/items/teapot", controller: c, action: "teapot", security: { public: true }, filters: ["teapot"] },
  { method: "GET", path: "/items/wrapped", controller: c, action: "wrapped", security: { public: true }, interceptors: ["wrap"] },
  { method: "GET", path: "/items/slow", controller: c, action: "slow", security: { public: true } },
  { method: "GET", path: "/items/versioned", controller: c, action: "versioned", version: "2", security: { public: true } },
  { method: "GET", path: "/items/relayed/:id", controller: c, action: "relayed", metadata: { service: "stock" }, ${read} },
  { method: "GET", path: "/items/remote/:id", controller: c, action: "remote", metadata: { service: "stock" }, ${read} },
  { method: "GET", path: "/items/undeclared", controller: c, action: "undeclared", security: { public: true } },
  { method: "POST", path: "/items", controller: c, action: "create", ${write} },
  { method: "POST", path: "/items/made", controller: c, action: "made", ${write} },
  { method: "DELETE", path: "/items/:id", controller: c, action: "remove", ${write} },
] });`,
};

/** One module with one controller, for the start-up checks: `body` is the class body, `routes` the entries of ROUTES.pso.ts. */
export const oneModule = (body: string, routes: string, extra: { module?: string; before?: string } = {}): Record<string, string> => ({
  ".app/guards/jwt.guard.ts": guard,
  "modules/one/controllers/one.controller.ts": `import { Body, Controller, Get, Post } from "@nestjs/common"; import { Dto } from "@pso/http"; ${extra.before ?? ""}\n@Controller("one") export class OneController { ${body} }`,
  "modules/one/routes/ROUTES.pso.ts": `import { defineRoutes } from "@pso/http"; import { OneController as c } from "../controllers/one.controller"; export default defineRoutes({ routes: [${routes}] });`,
  "modules/one/MODULE.pso.ts": `import { defineModule } from "@pso/core"; import routes from "./routes/ROUTES.pso"; import { OneController } from "./controllers/one.controller"; export default defineModule({ name: "one", controllers: [OneController], providers: [], imports: [], exports: [], routes${extra.module ?? ""} } as any);`,
});
