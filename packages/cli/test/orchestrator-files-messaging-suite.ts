import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { resetLogging } from "@pso/http";
import { fakeUpstreams } from "@pso/testing/http";
import { TestIssuer } from "@pso/testing/security";
import { dockerAvailable, up } from "../../../support/scripts/dispatch-brokers.mjs";
import { cuttable } from "../../dispatch/test/cuttable.ts";

/**
 * Files, PSO Channels and PSO Dispatch in an orchestrator of a web framework: the same application, written with the decorators of each
 * one, a real HTTP service behind it, real WebSocket connections and a real broker (Redis).
 */
interface Orchestrator { url: string; request(method: string, path: string, o?: { token?: string; body?: unknown }): Promise<{ status: number; text(): Promise<string>; json(): Promise<any> }>; close(): Promise<void> }
interface Kit {
  framework: "nestjs" | "fastify";
  create(o: { appDir: string; workspaceFile: string; env: Record<string, string>; replace?: ReadonlyArray<readonly [any, unknown]> }): Promise<Orchestrator>;
  appOf(sources: Record<string, string>, config?: object): { appDir: string; projectDir: string; remove(): void };
  UpstreamClient: unknown;
}
const guard = `import { JwtGuard } from "@pso/security"; export default JwtGuard.create();`;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(40_000)]);
const sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

function sources(nest: boolean): Record<string, string> {
  const http = nest ? `import { Body, Controller, Get, Injectable, Param, Post } from "@nestjs/common"; import { UpstreamClient } from "@pso/http"; import { relay, relayDownload } from "@pso/nestjs";`
    : `import { Body, Controller, Get, Injectable, Param, Post, RestController, UpstreamClient } from "@pso/http"; import { relay, relayDownload } from "@pso/fastify";`;
  const body = (dto: string): string => (nest ? `@Body() body: ${dto}` : `@Body(${dto}) body: ${dto}`), route = `security: { guard: "jwt", scopes: ["files:write"] }, metadata: { service: "store" }`;
  return {
    ".app/guards/jwt.guard.ts": guard,
    "modules/files/dto/photo.dto.ts": `import { Dto, FileField, IntegerField, MinLength, Optional, StringField } from "@pso/http";
@Dto() export class PhotoDto { @StringField() @MinLength(3) title!: string; @Optional() @IntegerField() position?: number; @FileField({ maxSize: 60000, mimeTypes: ["image/png"] }) photo!: unknown }`,
    "modules/files/dto/order.dto.ts": `import { Dto, StringField } from "@pso/http"; @Dto() export class OrderDto { @StringField() orderId!: string; @StringField() user!: string }`,
    "modules/files/services/ledger.ts": `${nest ? `import { Injectable } from "@nestjs/common";` : `import { Injectable } from "@pso/http";`} @Injectable() export class Ledger { readonly entries: string[] = []; write(e: string) { this.entries.push(e); } }`,
    "modules/files/channels/order.channel.ts": `import { Channel, OnSubscribe, Context, ChannelParam } from "@pso/channels"; import type { ChannelContext } from "@pso/channels"; import { Scopes } from "@pso/http"; import { Ledger } from "../services/ledger";
@Channel("order.{user}", { visibility: "private", publishers: ["shop-api"] }) export class OrderChannel { constructor(private readonly ledger: Ledger) {}
  @OnSubscribe() @Scopes("orders:read") authorize(@ChannelParam("user") user: string, @Context() c: ChannelContext) { this.ledger.write("subscribe " + user); return c.user?.subject === user; } }`,
    "modules/files/controllers/files.controller.ts": `${http} import { Dispatch } from "@pso/dispatch"; import { ChannelPublisher } from "@pso/channels";
import { PhotoDto } from "../dto/photo.dto"; import { OrderDto } from "../dto/order.dto"; import { Ledger } from "../services/ledger";
${nest ? `@Controller("files")` : `@Controller() @RestController("/files")`} export class FilesController { constructor(private readonly services: UpstreamClient, private readonly dispatch: Dispatch, private readonly channels: ChannelPublisher, private readonly ledger: Ledger) {}
  @Post("/photos") upload(${body("PhotoDto")}) { return relay(this.services, "store", "POST", "/photos", { body, credentials: "caller" }); }
  @Get("/:id") download(@Param("id") id: string) { return relayDownload(this.services, "store", "/files/:id", { params: { id }, credentials: "caller", maxResponseBytes: 5000000 }); }
  @Post("/orders") order(${body("OrderDto")}) { return this.dispatch.publish("orders.created", { ...body }).then(() => ({ published: true })); }
  @Post("/notify") async notify(${body("OrderDto")}) { await this.channels.publish("order." + body.user, "order.paid", { orderId: body.orderId }); return { sent: true }; }
  @Get("/ledger/all") entries() { return this.ledger.entries; } }`,
    "modules/files/MODULE.pso.ts": `import { defineModule } from "@pso/core"; import routes from "./routes/ROUTES.pso"; import { FilesController } from "./controllers/files.controller"; import { Ledger } from "./services/ledger"; import { OrderChannel } from "./channels/order.channel";
export default defineModule({ name: "files", controllers: [FilesController], providers: [Ledger], channels: [OrderChannel], imports: [], exports: [], routes });`,
    "modules/files/routes/ROUTES.pso.ts": `import { defineRoutes } from "@pso/http"; import { FilesController as c } from "../controllers/files.controller"; export default defineRoutes({ routes: [
  { method: "POST", path: "/files/photos", controller: c, action: "upload", ${route} }, { method: "GET", path: "/files/:id", controller: c, action: "download", ${route} },
  { method: "POST", path: "/files/orders", controller: c, action: "order", security: { guard: "jwt", scopes: ["files:write"] } }, { method: "POST", path: "/files/notify", controller: c, action: "notify", security: { guard: "jwt", scopes: ["files:write"] } },
  { method: "GET", path: "/files/ledger/all", controller: c, action: "entries", security: { guard: "jwt" } } ] });`,
    "dispatch/orders/EVENTS.pso.ts": `import { defineEvents, DispatchConsumer, type ConsumeContext } from "@pso/dispatch"; import { ChannelPublisher } from "@pso/channels"; import { Ledger } from "../../modules/files/services/ledger";
@DispatchConsumer("orders.created") export class OrderCreatedConsumer { constructor(private readonly ledger: Ledger, private readonly channels: ChannelPublisher) {}
  async handle(p: any, ctx: ConsumeContext) { this.ledger.write("consumed " + p.orderId); await this.channels.publish("order." + p.user, "order.created", { orderId: p.orderId }); void ctx; } }
export default defineEvents({ events: [{ name: "orders.created", version: 1, channel: "orders-${randomUUID().slice(0, 8)}", schema: { type: "object", required: ["orderId", "user"], additionalProperties: false, properties: { orderId: { type: "string" }, user: { type: "string" } } } }], consumers: [OrderCreatedConsumer] });`,
  };
}

const until = async (what: string, f: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> => { for (const end = Date.now() + ms; Date.now() < end;) { if (await f()) return; await new Promise((r) => setTimeout(r, 25)); } assert.fail(`not reached in time: ${what}`); };
const temporary = (): string[] => readdirSync(tmpdir()).filter((n) => /^pso-upload/.test(n));

export function filesAndMessagingSuite(kit: Kit): void {
  const issuer = new TestIssuer({ audience: "pso-api" });
  const token = (scopes: string[] = ["files:write", "orders:read"], sub = "ana") => issuer.token({ sub, scopes });
  const received: Array<{ req: IncomingMessage; body: Buffer }> = [];
  const file = randomBytes(300_000);
  let cut = 0;
  const store = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c)).on("end", () => {
      received.push({ req, body: Buffer.concat(chunks) });
      const problem = (status: number, detail: string): void => { res.writeHead(status, { "content-type": "application/problem+json" }); res.end(JSON.stringify({ type: "x", title: "t", status, detail })); };
      const id = (req.url ?? "").split("/").at(-1);
      if (req.method === "POST") { if (chunks.length && Buffer.concat(chunks).includes("refuse-me")) return problem(415, "only photos of products"); res.writeHead(201, { "content-type": "application/json" }); return void res.end(JSON.stringify({ stored: true })); }
      if (id === "missing") return problem(404, "no such file");
      if (id === "large") { res.writeHead(200, { "content-length": "6000000" }); return void res.end(Buffer.alloc(6_000_000)); }
      if (id === "cut") { res.writeHead(200, { "content-type": "application/pdf", "content-length": "300000" }); res.write(file.subarray(0, 1000)); return void setTimeout(() => res.destroy(), 50); }
      if (id === "endless") { res.writeHead(200, { "content-type": "application/pdf" }); const t = setInterval(() => res.write(Buffer.alloc(1000)), 10); return void res.once("close", () => { clearInterval(t); cut++; }); }
      const range = /^bytes=0-(\d+)$/.exec(req.headers.range ?? "");
      if (range) { const end = Number(range[1]); res.writeHead(206, { "content-type": "application/pdf", "content-range": `bytes 0-${end}/${file.length}`, "content-length": String(end + 1) }); return void res.end(file.subarray(0, end + 1)); }
      res.writeHead(200, { "content-type": "text/html", "content-length": String(file.length), "set-cookie": "a=b", "x-internal": "stock-7", ...(id === "named" ? { "content-disposition": 'inline; filename="invoice.pdf"' } : {}) });
      res.end(file);
    });
  });
  let app: ReturnType<Kit["appOf"]>, plain: ReturnType<Kit["appOf"]>, workspaceFile: string, s: Orchestrator, skip: string | undefined, redis = "";
  const sockets: WebSocket[] = [];
  const upload = (form: FormData, t: string | undefined = token()) => fetch(`${s.url}/files/photos`, { method: "POST", body: form, headers: t ? { authorization: `Bearer ${t}` } : {} });
  const photo = (bytes: Uint8Array = PNG, name = "caneca azul.png", type = "image/png", fields: Record<string, string> = { title: "Mug" }): FormData => { const f = new FormData(); for (const [k, v] of Object.entries(fields)) f.set(k, v); f.set("photo", new Blob([bytes as never], { type }), name); return f; };
  const download = (id: string, headers: Record<string, string> = {}, t = token()) => fetch(`${s.url}/files/${id}`, { headers: { authorization: `Bearer ${t}`, ...headers } });
  const problem = async (r: Response, status: number, code: string): Promise<Record<string, unknown>> => { const text = await r.text(); assert.equal(r.status, status, text); const p = JSON.parse(text) as Record<string, unknown>; assert.equal(p["code"], code); assert.match(r.headers.get("content-type") ?? "", /^application\/problem\+json/); return p; };
  const socket = async (t: string) => {
    const ws = new WebSocket(`${s.url.replace("http", "ws")}/channels`, "pso.channels.v1", { headers: { authorization: `Bearer ${t}` } }), frames: Array<Record<string, any>> = [];
    let closed = false;
    sockets.push(ws);
    ws.on("message", (d) => frames.push(JSON.parse(String(d)) as Record<string, any>)); ws.on("close", () => { closed = true; });
    await new Promise<void>((ok, no) => { ws.once("open", () => ok()); ws.once("error", no); });
    return { frames, closed: () => closed, async ask(m: object) { const id = randomUUID().slice(0, 8); ws.send(JSON.stringify({ v: 1, id, ...m })); await until(`an answer to ${JSON.stringify(m)}`, () => frames.some((f) => f["id"] === id)); return frames.find((f) => f["id"] === id)!; } };
  };
  const without = (): Record<string, string> => Object.fromEntries(Object.entries(sources(kit.framework === "nestjs")).filter(([k]) => !k.startsWith("dispatch/")).map(([k, v]) => [k, v.replace(/import \{ Dispatch \}[^;]*;/, "").replace("private readonly dispatch: Dispatch, ", "").replace(/this\.dispatch\.publish\([^)]*\)\.then\([^}]*\}\)\)/, "0")]));

  before(async () => {
    await issuer.serve();
    await new Promise<void>((ok) => store.listen(0, "127.0.0.1", ok));
    if (process.env["PSO_TEST_REDIS_URL"]) redis = process.env["PSO_TEST_REDIS_URL"];
    else if (dockerAvailable()) redis = (await up({ kinds: ["redis"] }) as Record<string, string>)["PSO_TEST_REDIS_URL"]!;
    else skip = "no Docker engine for the broker";
    app = kit.appOf(sources(kit.framework === "nestjs"), { dispatch: { enabled: true, provider: "redis" } });
    plain = kit.appOf(without());
    workspaceFile = join(app.projectDir, "pso.workspace.json");
    writeFileSync(workspaceFile, JSON.stringify({ schemaVersion: 1, name: "shop", services: [{ name: "store", path: "store", runtime: "spring-boot", role: "service", port: (store.address() as AddressInfo).port, prefix: "/api" }] }));
    s = await start();
  });
  const start = (o: { env?: Record<string, string>; replace?: ReadonlyArray<readonly [any, unknown]>; plain?: boolean } = {}): Promise<Orchestrator> => kit.create({ appDir: (skip || o.plain ? plain : app).appDir, workspaceFile, env: { ...issuer.env(), PSO_SERVICE: "shop-api", MAX_BODY_BYTES: "2000", ...(skip || o.plain ? {} : { PSO_DISPATCH_REDIS_URL: redis }), ...o.env }, ...(o.replace ? { replace: o.replace } : {}) });
  after(async () => { for (const w of sockets) w.terminate(); await s?.close(); await issuer.close(); store.closeAllConnections(); store.close(); resetLogging(); app?.remove(); plain?.remove(); });

  test("a file is validated and reaches the service once, as a new form with the caller's token and nothing else of the request", async () => {
    received.length = 0;
    const before = temporary().length, r = await upload(photo(PNG, "caneca azul.png", "image/png", { title: "Mug", position: "2" }));
    assert.equal(r.status, 201, await r.clone().text());
    assert.deepEqual(await r.json(), { stored: true });
    assert.equal(received.length, 1);
    const { req, body } = received[0]!;
    assert.equal(req.url, "/api/photos");
    assert.equal(req.headers["x-correlation-id"], r.headers.get("x-correlation-id"));
    assert.match(req.headers.authorization ?? "", /^Bearer ey/);
    assert.equal(Number(req.headers["content-length"]), body.length);
    const form = await new Response(body as never, { headers: { "content-type": req.headers["content-type"]! } }).formData(), sent = form.get("photo") as File;
    assert.deepEqual([form.get("title"), form.get("position"), sent.name, sent.type, sha(new Uint8Array(await sent.arrayBuffer()))], ["Mug", "2", "caneca azul.png", "image/png", sha(PNG)]);
    await until("the temporary files are removed", () => temporary().length <= before);
  });

  test("401 and 403 before a file is read; 400, 413 and 415 for what is not the declared file; the service never sees them", async () => {
    received.length = 0;
    await problem(await upload(photo(), ""), 401, "PSO_AUTH_UNAUTHORIZED");
    await problem(await upload(photo(), token(["other"])), 403, "PSO_AUTH_FORBIDDEN");
    const p = await problem(await upload(photo(Buffer.from("MZ not a picture at all"), "x.png", "image/png", { title: "M", extra: "1" })), 400, "PSO_VALIDATION_FAILED");
    assert.deepEqual((p["errors"] as Array<{ field: string }>).map((e) => e.field).sort(), ["extra", "photo", "title"]);
    const none = new FormData(); none.set("title", "Mug");
    await problem(await upload(none), 400, "PSO_VALIDATION_FAILED");
    await problem(await upload(photo(Buffer.concat([PNG, randomBytes(30_000)]))), 413, "PSO_FILE_TOO_LARGE");
    await problem(await upload(photo(Buffer.concat([PNG, randomBytes(400_000)]))), 413, "PSO_HTTP_PAYLOAD_TOO_LARGE");
    const raw = (body: string, type: string) => fetch(`${s.url}/files/photos`, { method: "POST", body, headers: { authorization: `Bearer ${token()}`, "content-type": type } });
    await problem(await raw("{}", "application/json"), 415, "PSO_HTTP_UNSUPPORTED_MEDIA_TYPE");
    await problem(await raw("no boundary here", "multipart/form-data; boundary=x"), 400, "PSO_HTTP_MALFORMED_MULTIPART");
    assert.equal(received.length, 0);
  });

  test("the service's refusal of a file is answered with its status and its safe detail", async () => {
    assert.equal((await problem(await upload(photo(Buffer.concat([PNG, Buffer.from("refuse-me")]))), 415, "PSO_HTTP_UNSUPPORTED_MEDIA_TYPE"))["detail"], "only photos of products");
  });

  test("a download is the file of the service, with headers that keep the browser from running or caching it", async () => {
    const r = await download("invoice");
    assert.equal(r.status, 200);
    assert.equal(sha(new Uint8Array(await r.arrayBuffer())), sha(file));
    assert.deepEqual(["content-type", "content-length", "content-disposition", "x-content-type-options", "content-security-policy", "cache-control", "set-cookie", "x-internal"].map((h) => r.headers.get(h)), ["text/html", "300000", "attachment", "nosniff", "sandbox", "private, no-store", null, null]);
    assert.equal((await download("named").then(async (x) => { await x.arrayBuffer(); return x; })).headers.get("content-disposition"), 'inline; filename="invoice.pdf"');
    const part = await download("invoice", { range: "bytes=0-99" });
    assert.deepEqual([part.status, part.headers.get("content-range"), (await part.arrayBuffer()).byteLength], [206, "bytes 0-99/300000", 100]);
  });

  test("a download that cannot be served is a problem; one that breaks is never a complete file", async () => {
    assert.equal((await problem(await download("missing"), 404, "PSO_HTTP_NOT_FOUND"))["detail"], "no such file");
    await problem(await download("invoice", {}, token(["other"])), 403, "PSO_AUTH_FORBIDDEN");
    const large = await download("large"); // 5 MB is the most this route accepts
    assert.equal(large.status, 502, await large.text());
    await assert.rejects(download("cut").then((r) => r.arrayBuffer()));
    const gone = new AbortController(), r = await fetch(`${s.url}/files/endless`, { headers: { authorization: `Bearer ${token()}` }, signal: gone.signal });
    await r.body!.getReader().read();
    gone.abort();
    await until("the service stops when the client goes away", () => cut === 1);
  });

  test("Channels: a valid token connects, the scope and the rule of the channel decide, and the server's event arrives", async () => {
    await assert.rejects(socket("not-a-token"), /401/);
    const ana = await socket(token()), eva = await socket(token(["files:write"], "eva"));
    assert.equal((await ana.ask({ t: "subscribe", channel: "order.ana" }))["t"], "ack");
    assert.equal((await ana.ask({ t: "subscribe", channel: "order.eva" }))["code"], "PSO_CHANNEL_FORBIDDEN"); // someone else's
    assert.equal((await eva.ask({ t: "subscribe", channel: "order.eva" }))["code"], "PSO_CHANNEL_FORBIDDEN"); // without the scope
    assert.equal((await s.request("POST", "/files/notify", { token: token(), body: { orderId: "9", user: "ana" } })).status, 201);
    await until("the event", () => ana.frames.some((f) => f["type"] === "order.paid"));
    assert.deepEqual(ana.frames.find((f) => f["type"] === "order.paid")!["payload"], { orderId: "9" });
    assert.ok(!eva.frames.some((f) => f["t"] === "event"));
    assert.ok(((await (await s.request("GET", "/files/ledger/all", { token: token() })).json()) as string[]).includes("subscribe ana")); // the channel uses the provider of its module
  });

  test("Dispatch: a published event goes through the broker, its consumer uses the module's provider and tells the browser", async (t) => {
    if (skip) return t.skip(skip);
    const ana = await socket(token());
    await ana.ask({ t: "subscribe", channel: "order.ana" });
    const orderId = randomUUID(), r = await s.request("POST", "/files/orders", { token: token(), body: { orderId, user: "ana" } });
    assert.equal(r.status, 201, await r.text());
    await until("the consumer", async () => ((await (await s.request("GET", "/files/ledger/all", { token: token() })).json()) as string[]).includes(`consumed ${orderId}`));
    await until("the event in the browser", () => ana.frames.some((f) => f["type"] === "order.created" && f["payload"].orderId === orderId));
    const ready = await (await s.request("GET", "/health/ready")).json() as { checks: Record<string, { status: string }> };
    assert.equal(ready.checks["dispatch"]?.status, "UP");
  });

  // from here on, other orchestrators start in this process: security is registered once per process, so `s` is not used any more
  test("a test replaces the service: the download is what it answers", async () => {
    const fake = fakeUpstreams().on("store", "GET", "/files/:id").reply(200, "PDF", { "content-type": "application/pdf" }).on("store", "POST", "/photos").reply(201, { ok: 1 });
    const t = await start({ plain: true, replace: [[kit.UpstreamClient, fake]] });
    try { const r = await fetch(`${t.url}/files/7`, { headers: { authorization: `Bearer ${token()}` } }); assert.deepEqual([r.status, r.headers.get("content-type"), await r.text()], [200, "application/pdf", "PDF"]); } finally { await t.close(); }
  });

  test("Dispatch without its broker: 503 within the limit, saying whether the event can still arrive; the refused one is not delivered later", async (c) => {
    if (skip) return c.skip(skip);
    const link = await cuttable(redis), t = await start({ env: { PSO_DISPATCH_REDIS_URL: link.url, PSO_DISPATCH_PUBLISH_TIMEOUT: "800ms" } });
    const order = (orderId: string) => t.request("POST", "/files/orders", { token: token(), body: { orderId, user: "ana" } });
    const refused = async (orderId: string, code: string): Promise<void> => {
      const t0 = Date.now(), r = await order(orderId), body = await r.json() as Record<string, unknown>;
      assert.deepEqual([r.status, body["code"], body["status"]], [503, code, 503], JSON.stringify(body));
      assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
      assert.doesNotMatch(JSON.stringify(body), /redis|127\.0\.0\.1|orders\.created/i);
    };
    try {
      assert.equal((await order("before")).status, 201);
      await link.cut();
      await new Promise((r) => setTimeout(r, 100));
      await refused("lost", "PSO_EVENT_NOT_SENT");
      await link.restore();
      await until("publishing works again", async () => (await order("after")).status === 201);
      const seen = async () => (await Promise.all([s, t].map(async (o) => (await (await o.request("GET", "/files/ledger/all", { token: token() })).json()) as string[]))).flat(); // one consumer group: either may handle it
      await until("the consumer", async () => (await seen()).includes("consumed after"));
      assert.ok(!(await seen()).includes("consumed lost"));
      link.freeze();
      await refused("unknown", "PSO_EVENT_NOT_CONFIRMED");
    } finally { await link.restore(); await t.close(); await link.close(); }
  });

  test("shutdown closes the connections of the browsers and ends promptly", async () => {
    const t = await start({ plain: true }), was = s;
    s = t;
    const c = await socket(token()).finally(() => { s = was; }), t0 = Date.now();
    await t.close();
    await until("the socket closes", c.closed);
    assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
  });

  test("start-up refuses Dispatch without a broker address, an undeclared channel class and Dispatch that the project does not have", async () => {
    await assert.rejects(kit.create({ appDir: app.appDir, workspaceFile, env: issuer.env() }), /dispatch initialization failed[\s\S]*redis/i);
    const all = without(), channel = "modules/files/channels/order.channel.ts", bad = kit.appOf({ ...all, [channel]: all[channel]!.replace(/@Channel\([^)]*\) /, "") });
    try { await assert.rejects(kit.create({ appDir: bad.appDir, workspaceFile, env: issuer.env() }), /channel declarations are invalid/); } finally { bad.remove(); }
    const full = sources(kit.framework === "nestjs"), undeclared = kit.appOf(Object.fromEntries(Object.entries(full).filter(([k]) => !k.startsWith("dispatch/"))));
    try { await assert.rejects(kit.create({ appDir: undeclared.appDir, workspaceFile, env: issuer.env() }), /FilesController injects Dispatch: run `pso dispatch:install/); } finally { undeclared.remove(); }
  });

}
