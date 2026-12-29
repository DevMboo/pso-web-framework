import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { pso, tmp, prepare, unusedPort } from "./helpers.ts";
import { psoJavaInstalled, psoJavaVersion } from "../src/specs.ts";

/**
 * `pso make:client <service>` generates a typed client from the service's contract (schemas + operations), for the orchestrator
 * (UpstreamClient provider + types) and for a layered Spring service (PsoHttpClient component + records). The generated code compiles
 * with the real compilers and calls a real HTTP server; regeneration is deterministic and never replaces an edited file silently.
 */

const dirs: string[] = [];
const servers: Server[] = [];
after(async () => {
  for (const s of servers) { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); }
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* the OS reaps temp */ } }
});

const CONTRACT = {
  name: "orders", version: "1.0.0", service: "orders",
  schemas: {
    Order: { type: "object", properties: { id: { type: "string", format: "uuid" }, total: { type: "number", format: "decimal" }, status: { $ref: "OrderStatus" }, lines: { type: "array", items: { $ref: "OrderLine" } }, note: { type: "string", nullable: true } }, required: ["id", "total", "status", "lines"] },
    OrderLine: { type: "object", properties: { sku: { type: "string" }, quantity: { type: "integer" } }, required: ["sku", "quantity"] },
    OrderStatus: { type: "string", enum: ["OPEN", "PAID"] },
    CreateOrder: { type: "object", properties: { lines: { type: "array", items: { $ref: "OrderLine" } } }, required: ["lines"] },
  },
  operations: [
    { id: "ordersList", method: "GET", path: "/orders", query: { status: { type: "string" }, page: { type: "integer" } }, response: { type: "array", items: { $ref: "Order" } } },
    { id: "ordersGet", method: "GET", path: "/orders/{id}", response: { $ref: "Order" } },
    { id: "ordersCreate", method: "POST", path: "/orders", request: { $ref: "CreateOrder" }, response: { $ref: "Order" } },
    { id: "ordersDelete", method: "DELETE", path: "/orders/{id}" },
  ],
};
const ORDER = { id: "0b7e3c1e-0000-4000-8000-000000000001", total: 12.5, status: "OPEN", lines: [{ sku: "A-1", quantity: 2 }], note: null };

interface Ws { root: string; gw: string; orders: string; ok: (...argv: string[]) => Promise<string>; writeContract: (c: object) => void }
let built: Promise<Ws> | undefined;
const workspace = (): Promise<Ws> => (built ??= (async () => {
  const base = tmp("pso-client-"); dirs.push(base);
  assert.equal((await pso(base, "create", "workspace", "w", "--layout", "flat")).code, 0);
  const root = join(base, "w");
  const ok = async (...argv: string[]): Promise<string> => { const r = await pso(root, ...argv); assert.equal(r.code, 0, `pso ${argv.join(" ")}\n${r.out}${r.err}`); return r.out; };
  await ok("create", "orchestrator", "gw", "--runtime", "pso");
  await ok("create", "service", "orders", "--port", String(await unusedPort()));
  const gw = join(root, "gw"), orders = join(root, "orders");
  const writeContract = (c: object): void => {
    for (const d of [join(gw, "src", ".app", "contracts"), join(orders, "src", "main", "resources", "contracts")]) { mkdirSync(d, { recursive: true }); writeFileSync(join(d, "orders.contract.json"), JSON.stringify(c, null, 2) + "\n"); }
  };
  writeContract(CONTRACT);
  await ok("make:module", "shop", "--service", "gw");
  return { root, gw, orders, ok, writeContract };
})());

async function stubOrders(): Promise<{ port: number; seen: Array<{ method: string; url: string; body: string }> }> {
  const seen: Array<{ method: string; url: string; body: string }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") });
      if (req.method === "DELETE") { res.writeHead(204); res.end(); return; }
      const body = JSON.stringify(req.url?.startsWith("/orders?") || req.url === "/orders" && req.method === "GET" ? [ORDER] : ORDER);
      res.writeHead(req.method === "POST" ? 201 : 200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      res.end(body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return { port: (server.address() as AddressInfo).port, seen };
}

test("contract schemas are validated by pso validate (PSO_CONTRACT_SCHEMA)", { timeout: 300_000 }, async () => {
  const ws = await workspace();
  assert.equal((await pso(ws.root, "validate")).code, 0);
  ws.writeContract({ ...CONTRACT, operations: [{ id: "x", method: "GET", path: "/x", response: { $ref: "Missing" } }] });
  const bad = await pso(ws.root, "validate");
  assert.equal(bad.code, 1);
  assert.match(bad.out + bad.err, /PSO_CONTRACT_SCHEMA.*names no schema/);
  ws.writeContract(CONTRACT);
});

test("orchestrator: typed client generated into the module, registered, deterministic, compiled and calling a real server", { timeout: 600_000 }, async () => {
  const ws = await workspace();
  const out = await ws.ok("make:client", "orders", "--service", "gw", "--module", "shop");
  assert.match(out, /created\s+src\/modules\/shop\/contracts\/orders-client\.contract\.ts/);
  assert.match(out, /created\s+src\/modules\/shop\/providers\/orders-client\.provider\.ts/);
  assert.match(out, /updated\s+src\/modules\/shop\/MODULE\.pso\.ts/);
  const typesFile = join(ws.gw, "src", "modules", "shop", "contracts", "orders-client.contract.ts");
  const clientFile = join(ws.gw, "src", "modules", "shop", "providers", "orders-client.provider.ts");
  const types = readFileSync(typesFile, "utf8");
  assert.match(types, /^\/\/ @pso-generated make:client contract=orders@1\.0\.0 digest=[0-9a-f]{16}/);
  assert.match(types, /export interface Order \{[\s\S]*id: string;[\s\S]*note\?: string \| null;/);
  assert.match(types, /export type OrderStatus = "OPEN" \| "PAID";/);
  assert.match(readFileSync(clientFile, "utf8"), /async ordersGet\(params: \{ id: string \| number \}, opts: CallOptions = \{\}\): Promise<Order>/);

  // deterministic: the same contract regenerates the same files
  const again = await ws.ok("make:client", "orders", "--service", "gw", "--module", "shop");
  assert.doesNotMatch(again, /created|updated/);

  // an edited file is never replaced silently: nothing at all is written
  writeFileSync(clientFile, readFileSync(clientFile, "utf8") + "// my change\n");
  ws.writeContract({ ...CONTRACT, version: "1.1.0" });
  const refused = await pso(ws.root, "make:client", "orders", "--service", "gw", "--module", "shop");
  assert.equal(refused.code, 1);
  assert.match(refused.out + refused.err, /Nothing was written[\s\S]*orders-client\.provider\.ts/);
  assert.match(readFileSync(typesFile, "utf8"), /contract=orders@1\.0\.0/, "the untouched types file was not written either");
  // with --force it is replaced; an untouched earlier generation is replaced without --force
  await ws.ok("make:client", "orders", "--service", "gw", "--module", "shop", "--force");
  assert.doesNotMatch(readFileSync(clientFile, "utf8"), /my change/);
  ws.writeContract(CONTRACT);
  const regen = await ws.ok("make:client", "orders", "--service", "gw", "--module", "shop");
  assert.match(regen, /updated\s+src\/modules\/shop\/contracts\/orders-client\.contract\.ts/);
  assert.match(readFileSync(typesFile, "utf8"), /contract=orders@1\.0\.0/);

  // compiles with the real TypeScript compiler, then calls a real server through the framework's UpstreamClient
  prepare(ws.gw);
  const req = createRequire(join(ws.gw, "package.json"));
  const http = await import(pathToFileURL(req.resolve("@pso/http")).href) as typeof import("@pso/http");
  const { OrdersClient } = await import(pathToFileURL(join(ws.gw, "dist", "modules", "shop", "providers", "orders-client.provider.js")).href) as { OrdersClient: new (c: unknown) => Record<string, (...a: unknown[]) => Promise<unknown>> };
  const stub = await stubOrders();
  http.Upstream.services.set("orders", { host: "127.0.0.1", port: stub.port, prefix: "" });
  const client = new OrdersClient(new http.UpstreamClient());
  assert.deepEqual(await client["ordersList"]!({ status: "OPEN", page: 2 }), [ORDER]);
  assert.deepEqual(await client["ordersGet"]!({ id: ORDER.id }), ORDER);
  assert.deepEqual(await client["ordersCreate"]!({ lines: [{ sku: "A-1", quantity: 2 }] }), ORDER);
  assert.equal(await client["ordersDelete"]!({ id: "a/b" }), undefined);
  assert.deepEqual(stub.seen.map((s) => `${s.method} ${s.url}`), ["GET /orders?status=OPEN&page=2", `GET /orders/${ORDER.id}`, "POST /orders", "DELETE /orders/a%2Fb"]);
  assert.equal(stub.seen[2]!.body, '{"lines":[{"sku":"A-1","quantity":2}]}');
});

const javaOk = spawnSync("java", ["-version"], { stdio: "ignore" }).status === 0;
const skip = !javaOk ? "JDK not found" : psoJavaInstalled(psoJavaVersion()) ? false : "PSO Java artifacts are not installed: run `pso java:install` first";
function mvnw(cwd: string, ...args: string[]) {
  const [cmd, base] = process.platform === "win32" ? ["cmd.exe", ["/d", "/c", ".\\mvnw.cmd"]] : ["./mvnw", []];
  return spawnSync(cmd!, [...(base as string[]), "-B", "-ntp", ...args], { cwd, encoding: "utf8", timeout: 900_000, maxBuffer: 128 * 1024 * 1024 });
}

test("Spring: records and a PsoHttpClient component generated, compiled, and calling a real server", { skip, timeout: 900_000 }, async () => {
  const ws = await workspace();
  const out = await ws.ok("make:client", "orders", "--service", "orders");
  const m = /created\s+(src\/main\/java\/(\S+)\/infrastructure\/client\/OrdersClient\.java)/.exec(out);
  assert.ok(m, out);
  const pkg = m[2]!.split("/").join(".");
  assert.match(out, /created\s+src\/main\/java\/\S+\/infrastructure\/client\/orders\/Order\.java/);
  const order = readFileSync(join(ws.orders, ...m[1]!.replace("OrdersClient.java", "orders/Order.java").split("/")), "utf8");
  assert.match(order, /public record Order\(\s*UUID id,\s*BigDecimal total,\s*OrderStatus status,\s*List<OrderLine> lines,\s*String note\)/);
  assert.doesNotMatch(await ws.ok("make:client", "orders", "--service", "orders"), /created|updated/, "deterministic");

  // a JUnit test in the generated service: the generated client on a real DefaultPsoHttpClient against a real JDK HTTP server
  const testDir = join(ws.orders, "src", "test", "java", ...pkg.split("."), "infrastructure", "client");
  mkdirSync(testDir, { recursive: true });
  writeFileSync(join(testDir, "GeneratedOrdersClientTest.java"), `package ${pkg}.infrastructure.client;

import static org.junit.jupiter.api.Assertions.assertEquals;

import ${pkg}.infrastructure.client.orders.*;
import com.pso.spring.autoconfigure.PsoProperties;
import com.pso.spring.http.DefaultPsoHttpClient;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.Test;

class GeneratedOrdersClientTest {
    @Test
    void callsARealServer() throws Exception {
        List<String> seen = new CopyOnWriteArrayList<>();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        String order = ${JSON.stringify(JSON.stringify(ORDER))};
        server.createContext("/", ex -> {
            seen.add(ex.getRequestMethod() + " " + ex.getRequestURI().getRawPath() + (ex.getRequestURI().getRawQuery() == null ? "" : "?" + ex.getRequestURI().getRawQuery()) + " " + new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            byte[] body = (ex.getRequestMethod().equals("GET") && ex.getRequestURI().getPath().equals("/orders") ? "[" + order + "]" : order).getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", "application/json");
            if (ex.getRequestMethod().equals("DELETE")) { ex.sendResponseHeaders(204, -1); ex.close(); return; }
            ex.sendResponseHeaders(200, body.length);
            ex.getResponseBody().write(body);
            ex.close();
        });
        server.start();
        try {
            PsoProperties.Remote remote = new PsoProperties.Remote();
            remote.setBaseUrl("http://127.0.0.1:" + server.getAddress().getPort());
            PsoProperties props = new PsoProperties();
            props.getHttp().getClient().getServices().put("orders", remote);
            OrdersClient client = new OrdersClient(new DefaultPsoHttpClient(props));
            List<Order> list = client.ordersList("OPEN", 2);
            assertEquals(1, list.size());
            assertEquals(OrderStatus.OPEN, list.get(0).status());
            Order one = client.ordersGet("${ORDER.id}");
            assertEquals(new java.math.BigDecimal("12.5"), one.total());
            assertEquals("A-1", one.lines().get(0).sku());
            client.ordersCreate(new CreateOrder(List.of(new OrderLine("A-1", 2))));
            client.ordersDelete("${ORDER.id}");
            assertEquals(List.of("GET /orders?status=OPEN&page=2 ", "GET /orders/${ORDER.id} ", "POST /orders {\\"lines\\":[{\\"sku\\":\\"A-1\\",\\"quantity\\":2}]}", "DELETE /orders/${ORDER.id} "), seen);
        } finally {
            server.stop(0);
        }
    }
}
`);
  const r = mvnw(ws.orders, "-o", "-q", "test", "-Dtest=GeneratedOrdersClientTest", "-Dsurefire.failIfNoSpecifiedTests=false");
  assert.equal(r.status, 0, `${r.stdout.slice(-6000)}${r.stderr.slice(-3000)}`);
  assert.ok(existsSync(join(ws.orders, "target", "surefire-reports")));
});
