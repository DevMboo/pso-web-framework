import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { pso, tmp } from "./helpers.ts";
import { djangoClientFile, dotnetClientFiles, fastapiClientFile, laravelClientFiles, rustClientFile, snake } from "../src/client-gen-native.ts";
import type { ServiceContract } from "../src/client-gen.ts";

/**
 * `pso make:client` for the native runtimes (ASP.NET Core, Laravel, FastAPI, Django, Rust). The generators' output is checked as text
 * (determinism, marker, type mapping); the command is checked in a real workspace (files, Program.cs registration, conflicts, --force,
 * --dry-run, unchanged regeneration); and the generated code of each runtime is compiled / imported against the real SDK and calls a
 * real local HTTP server through the SDK's service client:
 *   FastAPI, Django   the repository's Python virtual environment with the SDK sources, against a Node HTTP server of this test
 *   Laravel           PHPUnit + Orchestra Testbench of the pso-laravel package (in the pso-toolchain-php:8.4 image), the client resolved
 *                     from the container, against `php -S` in the same container
 *   ASP.NET Core      a console project that references the generated service's project (so its Program.cs and the generated files are
 *                     compiled with the service's own settings, warnings as errors) in the .NET SDK image, against Kestrel in the same process
 */

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const dirs: string[] = [];
const servers: Server[] = [];
after(async () => {
  for (const s of servers) { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); }
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* the OS reaps temp */ } }
});

const CONTRACT = {
  name: "orders", version: "1.0.0", service: "orders",
  schemas: {
    Order: {
      type: "object", description: "An order as the orders service returns it.",
      properties: {
        id: { type: "string", format: "uuid" }, total: { type: "number", format: "decimal" }, status: { $ref: "OrderStatus" },
        lines: { type: "array", items: { $ref: "OrderLine" } }, note: { type: "string", nullable: true, description: "free text" },
        placedOn: { type: "string", format: "date" }, createdAt: { type: "string", format: "date-time" }, paid: { type: "boolean" },
        weight: { type: "number" }, version: { type: "integer", format: "int64" }, tax: { type: "string", format: "decimal" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["id", "total", "status", "lines", "note", "createdAt"],
    },
    OrderLine: { type: "object", properties: { sku: { type: "string" }, quantity: { type: "integer" } }, required: ["sku", "quantity"] },
    OrderStatus: { type: "string", enum: ["OPEN", "PAID"] },
    CreateOrder: { type: "object", properties: { lines: { type: "array", items: { $ref: "OrderLine" } }, note: { type: "string", nullable: true }, placedOn: { type: "string", format: "date" } }, required: ["lines"] },
  },
  operations: [
    { id: "ordersList", method: "GET", path: "/orders", query: { status: { type: "string" }, page: { type: "integer" }, paid: { type: "boolean" } }, response: { type: "array", items: { $ref: "Order" } } },
    { id: "ordersGet", method: "GET", path: "/orders/{id}", response: { $ref: "Order" } },
    { id: "ordersCreate", method: "POST", path: "/orders", request: { $ref: "CreateOrder" }, response: { $ref: "Order" } },
    { id: "ordersNote", method: "PUT", path: "/orders/{id}/note", request: { type: "string", nullable: true }, response: { $ref: "Order" } },
    { id: "ordersDelete", method: "DELETE", path: "/orders/{id}" },
  ],
} as const;
const C = CONTRACT as unknown as ServiceContract;
const ID = "0b7e3c1e-0000-4000-8000-000000000001";
const ORDER = { id: ID, total: 12.5, status: "OPEN", lines: [{ sku: "A-1", quantity: 2 }], note: null, placedOn: "2026-12-01", createdAt: "2026-12-01T10:00:00Z", paid: false, weight: 1.25, version: 5000000000, tax: "2.10", tags: ["x"] };
/** What every runtime's harness calls, in this order, and what the server must have received. */
const EXPECTED_SEEN = [
  { method: "GET", url: "/orders?status=OPEN&page=2&paid=true", body: undefined },
  { method: "GET", url: "/orders/a%2Fb", body: undefined },
  { method: "POST", url: "/orders", body: { lines: [{ sku: "A-1", quantity: 2 }] } },
  { method: "PUT", url: `/orders/${ID}/note`, body: "hello" },
  { method: "DELETE", url: `/orders/${ID}`, body: undefined },
  { method: "GET", url: "/orders/missing", body: undefined },
];
const EXPECTED_CHECKS = { count: 1, status: "OPEN", total: "12.5", version: 5000000000, tax: "2.10", placedOn: "2026-12-01", note: null, sku: "A-1", quantity: 2, kind: "upstream_not_found", upstreamStatus: 404 };
const seenOf = (raw: Array<{ method: string; url: string; body: string }>) => raw.map((s) => ({ method: s.method, url: s.url, body: s.body ? JSON.parse(s.body) : undefined }));

const firstLine = (s: string): string => s.slice(0, s.indexOf("\n"));
const MARK = /@pso-generated make:client contract=orders@1\.0\.0 digest=[0-9a-f]{16} /;

// ---------------------------------------------------------------------------------------------------------------- generators (text)

test("snake_case names", () => {
  assert.equal(snake("createdAt"), "created_at");
  assert.equal(snake("orderID"), "order_id");
  assert.equal(snake("ordersList"), "orders_list");
  assert.equal(snake("HTTPServer"), "http_server");
});

test("ASP.NET Core generator: records with System.Text.Json names, string enums, nullable and required members, a client on IPsoServiceClient", () => {
  const files = dotnetClientFiles(C, "src/Billing", "Billing");
  assert.deepEqual(Object.keys(files).sort(), ["src/Billing/Clients/Orders/CreateOrder.cs", "src/Billing/Clients/Orders/Order.cs", "src/Billing/Clients/Orders/OrderLine.cs", "src/Billing/Clients/Orders/OrderStatus.cs", "src/Billing/Clients/OrdersClient.cs"]);
  assert.deepEqual(dotnetClientFiles(C, "src/Billing", "Billing"), files, "deterministic");
  for (const t of Object.values(files)) assert.match(firstLine(t), new RegExp(`^// ${MARK.source}`));
  const order = files["src/Billing/Clients/Orders/Order.cs"]!;
  assert.match(order, /namespace Billing\.Clients\.Orders;/);
  assert.match(order, /\/\/\/ <summary>An order as the orders service returns it\.<\/summary>\npublic sealed record Order/);
  for (const re of [
    /\[JsonPropertyName\("id"\)\]\n {4}public required Guid Id \{ get; init; \}/,
    /public required decimal Total \{ get; init; \}/,
    /public required OrderStatus Status \{ get; init; \}/,
    /public required IReadOnlyList<OrderLine> Lines \{ get; init; \}/,
    /\/\/\/ <summary>free text<\/summary>\n {4}\[JsonPropertyName\("note"\)\]\n {4}public required string\? Note \{ get; init; \}/,
    /\[JsonIgnore\(Condition = JsonIgnoreCondition\.WhenWritingNull\)\]\n {4}public DateOnly\? PlacedOn/,
    /public required DateTimeOffset CreatedAt/,
    /public bool\? Paid/, /public double\? Weight/, /public long\? Version/,
    /\[JsonNumberHandling\(JsonNumberHandling\.AllowReadingFromString \| JsonNumberHandling\.WriteAsString\)\]\n {4}public decimal\? Tax/,
    /public IReadOnlyList<string>\? Tags/,
  ]) assert.match(order, re);
  assert.match(files["src/Billing/Clients/Orders/OrderStatus.cs"]!, /\[JsonConverter\(typeof\(JsonStringEnumConverter<OrderStatus>\)\)\]\npublic enum OrderStatus\n\{\n {4}OPEN,\n {4}PAID,\n\}/);
  const client = files["src/Billing/Clients/OrdersClient.cs"]!;
  assert.match(client, /public sealed class OrdersClient\(IPsoServiceClient client\)/);
  assert.match(client, /public async Task<IReadOnlyList<Order>> OrdersListAsync\(string\? status = null, int\? page = null, bool\? paid = null, IReadOnlyDictionary<string, string>\? headers = null, string\? bearer = null, CancellationToken ct = default\)/);
  assert.match(client, /public async Task<Order> OrdersNoteAsync\(object id, string\? body,/);
  assert.match(client, /public async Task<JsonElement\?> OrdersDeleteAsync\(object id,/);
  assert.match(client, /\$"\/orders\/\{Segment\(id\)\}\/note"/);
  assert.match(client, /await client\.SendAsync\(Service, request, bearer, ct\)/);
});

test("Laravel generator: readonly DTOs with fromArray/toArray, backed enums, a client on Pso\\Laravel\\ServiceClient", () => {
  const files = laravelClientFiles(C);
  assert.deepEqual(Object.keys(files).sort(), ["app/Clients/Orders/CreateOrder.php", "app/Clients/Orders/Order.php", "app/Clients/Orders/OrderLine.php", "app/Clients/Orders/OrderStatus.php", "app/Clients/OrdersClient.php"]);
  assert.deepEqual(laravelClientFiles(C), files, "deterministic");
  for (const t of Object.values(files)) assert.match(firstLine(t), new RegExp(`^<\\?php // ${MARK.source}`));
  const order = files["app/Clients/Orders/Order.php"]!;
  assert.match(order, /namespace App\\Clients\\Orders;\n\n\/\*\* An order as the orders service returns it\. \*\/\nfinal readonly class Order/);
  // required first (in the contract's order), then the optional ones with a null default
  assert.match(order, /public string \$id,\n\s+public string \$total,\n\s+public OrderStatus \$status,\n\s+public array \$lines,\n\s+public \?string \$note,\n\s+public \\DateTimeImmutable \$createdAt,\n\s+public \?\\DateTimeImmutable \$placedOn = null,\n\s+public \?bool \$paid = null,\n\s+public \?float \$weight = null,\n\s+public \?int \$version = null,\n\s+public \?string \$tax = null,\n\s+public \?array \$tags = null,/);
  assert.match(order, /@param list<OrderLine> \$lines/);
  assert.match(order, /status: OrderStatus::from\(\$data\['status'\]\),/);
  assert.match(order, /lines: array_values\(array_map\(static fn \(mixed \$v0\) => OrderLine::fromArray\(\$v0\), \$data\['lines'\]\)\),/);
  assert.match(order, /'createdAt' => \$this->createdAt->format\(\\DATE_RFC3339_EXTENDED\),/);
  assert.match(order, /if \(\$this->placedOn !== null\) \{\n\s+\$out\['placedOn'\] = \$this->placedOn->format\('Y-m-d'\);/);
  assert.match(files["app/Clients/Orders/OrderStatus.php"]!, /enum OrderStatus: string\n\{\n {4}case OPEN = 'OPEN';\n {4}case PAID = 'PAID';\n\}/);
  const client = files["app/Clients/OrdersClient.php"]!;
  assert.match(client, /public function ordersList\(\?string \$status = null, \?int \$page = null, \?bool \$paid = null, array \$headers = \[\], \?string \$bearer = null\): array/);
  assert.match(client, /'paid' => \$paid === null \? null : \(\$paid \? 'true' : 'false'\)/);
  assert.match(client, /public function ordersGet\(string\|int \$id, array \$headers = \[\], \?string \$bearer = null\): Order/);
  assert.match(client, /'\/orders\/' \. rawurlencode\(\(string\) \$id\) \. '\/note'/);
  assert.match(client, /\$this->client->send\(self::SERVICE, \$method, \$path,/);
});

test("FastAPI generator: Pydantic v2 models with aliases, StrEnum, optional and nullable fields, an async client on pso.http.ServiceClient", () => {
  const text = fastapiClientFile(C);
  assert.equal(fastapiClientFile(C), text, "deterministic");
  assert.match(firstLine(text), new RegExp(`^# ${MARK.source}`));
  assert.match(text, /class OrderStatus\(StrEnum\):[\s\S]*?OPEN = "OPEN"\n {4}PAID = "PAID"/);
  assert.match(text, /class Order\(BaseModel\):\n {4}"""An order as the orders service returns it\."""/);
  for (const re of [/ {4}id: uuid\.UUID\n/, / {4}total: DecimalNumber\n/, / {4}status: OrderStatus\n/, / {4}lines: list\[OrderLine\]\n/,
    / {4}note: str \| None = Field\(description="free text"\)\n/, / {4}placed_on: date \| None = Field\(default=None, alias="placedOn"\)\n/,
    / {4}created_at: datetime = Field\(alias="createdAt"\)\n/, / {4}version: int \| None = None\n/, / {4}tax: Decimal \| None = None\n/, / {4}tags: list\[str\] \| None = None\n/]) assert.match(text, re);
  assert.match(text, /async def orders_list\(self, \*, status: str \| None = None, page: int \| None = None, paid: bool \| None = None, headers: Mapping\[str, str\] \| None = None, bearer: str \| None = None\) -> list\[Order\]:/);
  assert.match(text, /async def orders_note\(self, id: str \| int, body: str \| None, \*,/);
  assert.match(text, /f"\/orders\/\{_segment\(id\)\}\/note"/);
  assert.match(text, /await self\._client\.request\(SERVICE, "POST", "\/orders", json=_dump\(CreateOrder, body\)/);
});

test("Django generator: frozen dataclasses with from_json/to_json, StrEnum, a sync client on pso.http.SyncServiceClient", () => {
  const text = djangoClientFile(C);
  assert.equal(djangoClientFile(C), text, "deterministic");
  assert.match(firstLine(text), new RegExp(`^# ${MARK.source}`));
  assert.match(text, /@dataclass\(frozen=True, kw_only=True, slots=True\)\nclass Order:/);
  assert.match(text, / {4}created_at: datetime\n/);
  assert.match(text, / {4}placed_on: date \| None = None\n/);
  assert.match(text, /created_at=datetime\.fromisoformat\(data\["createdAt"\]\),/);
  assert.match(text, /note=data\.get\("note"\),/);
  assert.match(text, /"total": float\(self\.total\)/);
  assert.match(text, /if self\.tax is not None:\n {12}out\["tax"\] = str\(self\.tax\)/);
  assert.match(text, /def orders_get\(self, id: str \| int, \*, headers: Mapping\[str, str\] \| None = None, bearer: str \| None = None\) -> Order:/);
  assert.match(text, /return SyncServiceClient\(service\(\)\.settings\)/);
});

test("Rust generator: #[derive(Json)] structs that allow unknown members and leave None out, unit enums, a query struct, a client on pso::ServiceClient", () => {
  const text = rustClientFile(C);
  assert.equal(rustClientFile(C), text, "deterministic");
  assert.match(firstLine(text), new RegExp(`^// ${MARK.source}`));
  assert.match(text, /^use pso::client::\{Caller, ServiceClient, UpstreamError, path_segment\};\nuse pso::json::Value;\nuse pso::\{Decimal, Json, Timestamp, Uuid\};$/m);
  assert.match(text, /#\[derive\(Clone, Copy, Debug, PartialEq, Eq, Json\)\]\npub enum OrderStatus \{\n {4}\/\/\/ `OPEN`\n {4}#\[json\(rename = "OPEN"\)\]\n {4}Open,/);
  assert.match(text, /\/\/\/ An order as the orders service returns it\.\n#\[derive\(Clone, Debug, PartialEq, Json\)\]\n#\[json\(allow_unknown\)\]\npub struct Order \{/);
  for (const re of [/ {4}pub id: Uuid,\n/, / {4}pub total: Decimal,\n/, / {4}pub status: OrderStatus,\n/, / {4}pub lines: Vec<OrderLine>,\n/,
    / {4}\/\/\/ free text\n {4}pub note: Option<String>,\n/, / {4}#\[json\(omit_null\)\]\n {4}pub placed_on: Option<String>,\n/,
    / {4}pub created_at: Timestamp,\n/, / {4}#\[json\(omit_null\)\]\n {4}pub version: Option<i64>,\n/, / {4}pub tags: Option<Vec<String>>,\n/]) assert.match(text, re);
  assert.match(text, /#\[derive\(Clone, Debug, PartialEq, Eq, Json\)\]\n#\[json\(allow_unknown\)\]\npub struct OrderLine/, "Eq only without floats");
  assert.match(text, /pub struct OrdersListQuery \{[\s\S]*?pub status: Option<String>,[\s\S]*?pub page: Option<i64>,[\s\S]*?pub paid: Option<bool>,\n\}/);
  assert.match(text, /pub async fn orders_list\(&self, caller: Caller<'_>, query: &OrdersListQuery\) -> Result<Vec<Order>, UpstreamError> \{/);
  assert.match(text, /if let Some\(value\) = &query\.status \{\n {12}call = call\.query\("status", value\);/);
  assert.match(text, /if let Some\(value\) = &query\.page \{\n {12}call = call\.query\("page", &value\.to_string\(\)\);/);
  assert.match(text, /let path = format!\("\/orders\/\{\}\/note", path_segment\(id\)\);/);
  // 141 columns on one line: one argument per line, as rustfmt writes it
  assert.match(text, /pub async fn orders_note\(\n {8}&self,\n {8}caller: Caller<'_>,\n {8}id: &impl std::fmt::Display,\n {8}body: Option<&String>,\n {4}\) -> Result<Order, UpstreamError> \{/);
  assert.match(text, /\.with\(caller\)\.json\(&body\);/);
  assert.match(text, /let call = self\.client\.request\(SERVICE, "POST", "\/orders"\)\.with\(caller\)\.json\(body\);/);
  assert.match(text, /pub async fn orders_delete\([^)]*\) -> Result<Value, UpstreamError> \{\n[^\n]*\n[^\n]*\n {8}call\.send\(\)\.await\?\.value\(\)\n/, "no response type: the answer as a JSON value");
  assert.ok(text.split("\n").every((l) => l.length <= 140 || l.startsWith("//")), "rustfmt's width");
});

test("generators: a contract without schemas or types, reserved names, and parameters named like the method's own", () => {
  const bare = { name: "misc", version: "2.0.0", service: "misc-svc", operations: [{ id: "do-it", method: "POST", path: "/do/:class" }, { id: "find", method: "GET", path: "/find", query: { body: { type: "string" }, headers: { type: "boolean" } } }] } as unknown as ServiceContract;
  const cs = dotnetClientFiles(bare, "src/X", "X")["src/X/Clients/MiscSvcClient.cs"]!;
  assert.match(cs, /public async Task<JsonElement\?> DoItAsync\(object @class, object\? body,/);
  assert.match(cs, /FindAsync\(string\? bodyValue = null, bool\? headersValue = null, IReadOnlyDictionary/);
  assert.match(cs, /Query\(\("body", bodyValue\), \("headers", headersValue\)\)/);
  const php = laravelClientFiles(bare)["app/Clients/MiscSvcClient.php"]!;
  assert.match(php, /public function doIt\(string\|int \$class, mixed \$body, array \$headers = \[\], \?string \$bearer = null\): mixed/);
  assert.match(php, /public function find\(\?string \$bodyValue = null, \?bool \$headersValue = null,/);
  const py = fastapiClientFile(bare);
  assert.match(py, /async def do_it\(self, class_: str \| int, body: Any, \*, headers/);
  assert.match(py, /async def find\(self, \*, body_: str \| None = None, headers_: bool \| None = None, headers: Mapping/);
  assert.match(py, /params=_query\(\{"body": body_, "headers": headers_\}\)/);
  assert.doesNotMatch(py, /DecimalNumber|BaseModel|model_rebuild/);
  assert.match(djangoClientFile(bare), /def do_it\(self, class_: str \| int, body: Any, \*/);
  const rs = rustClientFile(bare);
  assert.match(rs, /pub async fn do_it\(&self, caller: Caller<'_>, class: &impl std::fmt::Display, body: &Value\) -> Result<Value, UpstreamError>/);
  assert.match(rs, /pub struct FindQuery \{[\s\S]*?pub body: Option<String>,[\s\S]*?pub headers: Option<bool>,/);
  assert.match(rs, /^use pso::json::Value;$/m);
  assert.doesNotMatch(rs, /^use pso::(\{|Json)/m, "no schema: no Json import");
  assert.match(rs, /pub struct MiscSvcClient \{/);
});

// ---------------------------------------------------------------------------------------------------------------- the command

interface Ws { root: string; dir: (svc: string) => string; ok: (...argv: string[]) => Promise<string> }
let built: Promise<Ws> | undefined;
const workspace = (): Promise<Ws> => (built ??= (async () => {
  const base = tmp("pso-client-native-"); dirs.push(base);
  assert.equal((await pso(base, "create", "workspace", "w", "--layout", "flat")).code, 0);
  const root = join(base, "w");
  const ok = async (...argv: string[]): Promise<string> => { const r = await pso(root, ...argv); assert.equal(r.code, 0, `pso ${argv.join(" ")}\n${r.out}${r.err}`); return r.out; };
  await ok("create", "orchestrator", "gw", "--runtime", "pso");
  for (const [name, runtime] of [["billing", "dotnet"], ["shop", "laravel"], ["api", "fastapi"], ["site", "django"]] as const) await ok("create", "service", name, "--runtime", runtime, "--no-lock");
  await ok("create", "service", "ledger", "--runtime", "rust", "--experimental", "--no-lock");
  const d = join(root, "gw", "src", ".app", "contracts");
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "orders.contract.json"), JSON.stringify(CONTRACT, null, 2) + "\n");
  return { root, dir: (svc) => join(root, svc), ok };
})());

test("make:client in each native service: files where the runtime expects them, Program.cs registration, deterministic regeneration", { timeout: 300_000 }, async () => {
  const ws = await workspace();
  const expected: Record<string, string[]> = {
    billing: ["src/Billing/Clients/OrdersClient.cs", "src/Billing/Clients/Orders/Order.cs", "src/Billing/Clients/Orders/OrderStatus.cs"],
    shop: ["app/Clients/OrdersClient.php", "app/Clients/Orders/Order.php", "app/Clients/Orders/OrderStatus.php"],
    api: ["app/clients/orders.py"],
    site: ["clients/orders.py"],
    ledger: ["src/clients/orders.rs", "src/clients/mod.rs"],
  };
  for (const [svc, files] of Object.entries(expected)) {
    const dry = await ws.ok("make:client", "orders", "--service", svc, "--dry-run");
    for (const f of files) { assert.match(dry, new RegExp(`\\[dry-run\\] created\\s+${f.replace(/[./]/g, "\\$&")}`)); assert.ok(!existsSync(join(ws.dir(svc), ...f.split("/"))), `dry-run wrote ${f}`); }
    const out = await ws.ok("make:client", "orders", "--service", svc);
    for (const f of files) assert.match(out, new RegExp(`created\\s+${f.replace(/[./]/g, "\\$&")}`));
    assert.match(out, /PSO_UPSTREAM_ORDERS=/);
    assert.doesNotMatch(await ws.ok("make:client", "orders", "--service", svc), /created|updated|overwritten/, `${svc}: regeneration of an unchanged contract changes nothing`);
  }
  const program = readFileSync(join(ws.dir("billing"), "src", "Billing", "Program.cs"), "utf8");
  assert.match(program, /var pso = builder\.AddPso\(\);(\r?\n)builder\.Services\.AddSingleton<Billing\.Clients\.OrdersClient>\(\); \/\/ typed client of "orders" \(pso make:client\)\1/);
  assert.equal(program.match(/OrdersClient/g)!.length, 1, "registered once");
  // Rust: the module is declared in src/clients/mod.rs and src/lib.rs, once
  assert.equal(readFileSync(join(ws.dir("ledger"), "src", "clients", "mod.rs"), "utf8").match(/^pub mod orders;$/gm)?.length, 1);
  assert.equal(readFileSync(join(ws.dir("ledger"), "src", "lib.rs"), "utf8").match(/^pub mod clients;$/gm)?.length, 1);
});

test("make:client in a native service: an edited file is a conflict and nothing is written; --force replaces it", { timeout: 300_000 }, async () => {
  const ws = await workspace();
  await ws.ok("make:client", "orders", "--service", "api");
  await ws.ok("make:client", "orders", "--service", "shop");
  const py = join(ws.dir("api"), "app", "clients", "orders.py");
  writeFileSync(py, readFileSync(py, "utf8") + "# my change\n");
  const order = join(ws.dir("shop"), "app", "Clients", "Orders", "Order.php");
  const client = join(ws.dir("shop"), "app", "Clients", "OrdersClient.php");
  writeFileSync(order, readFileSync(order, "utf8").replace("final readonly class Order", "final readonly class Order // mine"));
  const changed = { ...CONTRACT, version: "1.1.0" };
  writeFileSync(join(ws.root, "gw", "src", ".app", "contracts", "orders.contract.json"), JSON.stringify(changed, null, 2) + "\n");
  try {
    for (const [svc, file] of [["api", "app/clients/orders.py"], ["shop", "app/Clients/Orders/Order.php"]] as const) {
      const r = await pso(ws.root, "make:client", "orders", "--service", svc);
      assert.equal(r.code, 1);
      assert.match(r.out + r.err, new RegExp(`Nothing was written[\\s\\S]*${file.replace(/[./]/g, "\\$&")}`));
    }
    assert.match(readFileSync(client, "utf8"), /contract=orders@1\.0\.0/, "the untouched client was not written either");
    const forced = await ws.ok("make:client", "orders", "--service", "shop", "--force");
    assert.match(forced, /overwritten\s+app\/Clients\/Orders\/Order\.php/);
    assert.doesNotMatch(readFileSync(order, "utf8"), /\/\/ mine/);
    assert.match(readFileSync(client, "utf8"), /contract=orders@1\.1\.0/);
  } finally {
    writeFileSync(join(ws.root, "gw", "src", ".app", "contracts", "orders.contract.json"), JSON.stringify(CONTRACT, null, 2) + "\n");
    await ws.ok("make:client", "orders", "--service", "shop");
    await ws.ok("make:client", "orders", "--service", "api", "--force");
  }
});

// ---------------------------------------------------------------------------------------------------------------- generated code against real servers

async function stubOrders(): Promise<{ port: number; seen: Array<{ method: string; url: string; body: string }> }> {
  const seen: Array<{ method: string; url: string; body: string }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") });
      if (req.method === "DELETE") { res.writeHead(204); res.end(); return; }
      if (req.url === "/orders/missing") { const p = JSON.stringify({ type: "about:blank", title: "Not Found", status: 404 }); res.writeHead(404, { "content-type": "application/problem+json", "content-length": Buffer.byteLength(p) }); res.end(p); return; }
      const body = JSON.stringify(req.method === "GET" && req.url?.split("?")[0] === "/orders" ? [ORDER] : ORDER);
      res.writeHead(req.method === "POST" ? 201 : 200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      res.end(body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return { port: (server.address() as AddressInfo).port, seen };
}

const PY = join(repo, "dependency", "python", ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const pySkip = existsSync(PY) ? false : "the repository's Python virtual environment (dependency/python/.venv) is missing";
const PY_HARNESS = `
import asyncio, inspect, json, sys
from pso.settings import load_settings
from pso.http import ServiceClient, SyncServiceClient, UpstreamError

mode, port = sys.argv[1], sys.argv[2]
settings = load_settings({"PSO_SERVICE_NAME": "caller", "PSO_UPSTREAM_ORDERS": f"127.0.0.1:{port}", "PSO_UPSTREAM_ORDERS_TLS": "false"})
if mode == "fastapi":
    from app.clients.orders import CreateOrder, OrderLine, OrdersClient
    client = OrdersClient(ServiceClient(settings))
else:
    from clients.orders import CreateOrder, OrderLine, OrdersClient
    client = OrdersClient(SyncServiceClient(settings))


async def call(fn, *a, **kw):
    r = fn(*a, **kw)
    return await r if inspect.isawaitable(r) else r


async def main():
    listed = await call(client.orders_list, status="OPEN", page=2, paid=True)
    one = await call(client.orders_get, "a/b")
    created = await call(client.orders_create, CreateOrder(lines=[OrderLine(sku="A-1", quantity=2)]))
    noted = await call(client.orders_note, one.id, "hello")
    deleted = await call(client.orders_delete, one.id)
    try:
        await call(client.orders_get, "missing")
        kind, status = None, None
    except UpstreamError as e:
        kind, status = e.kind, e.status
    assert created.id == one.id and noted.status == one.status and deleted is None
    print(json.dumps({"count": len(listed), "status": str(listed[0].status), "total": str(one.total), "version": one.version, "tax": str(one.tax),
                      "placedOn": one.placed_on.isoformat(), "note": one.note, "sku": one.lines[0].sku, "quantity": one.lines[0].quantity,
                      "kind": kind, "upstreamStatus": status, "createdAt": one.created_at.isoformat(), "type": type(one.total).__name__}))

asyncio.run(main())
`;

function runAsync(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeout: number }): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { ...opts, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0, stdout, stderr });
    });
  });
}

for (const [runtime, svc] of [["fastapi", "api"], ["django", "site"]] as const) {
  test(`${runtime}: the generated client, imported with the SDK, calls a real HTTP server through ${runtime === "fastapi" ? "ServiceClient (async)" : "SyncServiceClient"}`, { skip: pySkip, timeout: 120_000 }, async () => {
    const ws = await workspace();
    await ws.ok("make:client", "orders", "--service", svc);
    const harness = join(tmp("pso-client-py-"), "harness.py"); dirs.push(join(harness, ".."));
    writeFileSync(harness, PY_HARNESS);
    const stub = await stubOrders();
    const sep = process.platform === "win32" ? ";" : ":";
    const r = await runAsync(PY, [harness, runtime, String(stub.port)], {
      cwd: ws.dir(svc), timeout: 100_000,
      env: { ...process.env, PYTHONPATH: [ws.dir(svc), join(repo, "dependency", "python", "pso-sdk", "src"), join(repo, "dependency", "python", "pso-django", "src")].join(sep), PYTHONDONTWRITEBYTECODE: "1" },
    });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const checks = JSON.parse(r.stdout.trim().split(/\r?\n/).pop()!);
    assert.deepEqual({ ...checks, createdAt: undefined, type: undefined }, { ...EXPECTED_CHECKS, createdAt: undefined, type: undefined });
    assert.equal(checks.type, "Decimal");
    assert.match(checks.createdAt, /^2026-12-01T10:00:00(\+00:00|Z)$/);
    assert.deepEqual(seenOf(stub.seen), EXPECTED_SEEN);
  });
}

const dockerOk = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { stdio: "ignore", timeout: 20_000 }).status === 0;
const hasImage = (ref: string): boolean => dockerOk && spawnSync("docker", ["image", "inspect", ref], { stdio: "ignore", timeout: 20_000 }).status === 0;
const dockerPath = (p: string): string => p.replace(/\\/g, "/");

const PHP_IMAGE = "pso-toolchain-php:8.4";
const phpSkip = !hasImage(PHP_IMAGE) ? `Docker image ${PHP_IMAGE} not found` : !existsSync(join(repo, "dependency", "php", "pso-laravel", "vendor", "orchestra")) ? "dependency/php/pso-laravel/vendor (with Orchestra Testbench) is missing" : false;
test("Laravel: the generated client, resolved from the container, calls a real HTTP server through Pso\\Laravel\\ServiceClient", { skip: phpSkip, timeout: 300_000 }, async () => {
  const ws = await workspace();
  await ws.ok("make:client", "orders", "--service", "shop");
  const h = tmp("pso-client-php-"); dirs.push(h);
  writeFileSync(join(h, "order.json"), JSON.stringify(ORDER));
  writeFileSync(join(h, "router.php"), `<?php
$body = file_get_contents('php://input');
file_put_contents('/tmp/seen.jsonl', json_encode(['method' => $_SERVER['REQUEST_METHOD'], 'url' => $_SERVER['REQUEST_URI'], 'body' => $body]) . "\\n", FILE_APPEND);
$order = file_get_contents('/h/order.json');
if ($_SERVER['REQUEST_METHOD'] === 'DELETE') { http_response_code(204); return true; }
if ($_SERVER['REQUEST_URI'] === '/orders/missing') { http_response_code(404); header('Content-Type: application/problem+json'); echo '{"title":"Not Found","status":404}'; return true; }
header('Content-Type: application/json');
http_response_code($_SERVER['REQUEST_METHOD'] === 'POST' ? 201 : 200);
echo ($_SERVER['REQUEST_METHOD'] === 'GET' && strtok($_SERVER['REQUEST_URI'], '?') === '/orders') ? "[{$order}]" : $order;
return true;
`);
  writeFileSync(join(h, "bootstrap.php"), `<?php
require '/repo/dependency/php/pso-laravel/vendor/autoload.php';
spl_autoload_register(static function (string $class): void {
    if (str_starts_with($class, 'App\\\\')) { $f = '/svc/app/' . str_replace('\\\\', '/', substr($class, 4)) . '.php'; if (is_file($f)) require $f; }
});
$GLOBALS['server'] = proc_open([PHP_BINARY, '-S', '127.0.0.1:18089', '/h/router.php'], [0 => ['file', '/dev/null', 'r'], 1 => ['file', '/tmp/server.out', 'a'], 2 => ['file', '/tmp/server.out', 'a']], $pipes);
for ($i = 0; $i < 100; $i++) { $s = @stream_socket_client('tcp://127.0.0.1:18089', $e, $m, 0.2); if ($s !== false) { fclose($s); break; } usleep(50000); }
`);
  writeFileSync(join(h, "GeneratedClientTest.php"), `<?php

declare(strict_types=1);

use App\\Clients\\Orders\\CreateOrder;
use App\\Clients\\Orders\\OrderLine;
use App\\Clients\\Orders\\OrderStatus;
use App\\Clients\\OrdersClient;
use Orchestra\\Testbench\\TestCase;
use Pso\\Laravel\\PsoServiceProvider;
use Pso\\Laravel\\UpstreamException;
use Pso\\Settings\\PsoSettings;

final class GeneratedClientTest extends TestCase
{
    protected function getPackageProviders($app): array
    {
        return [PsoServiceProvider::class];
    }

    public function testTheGeneratedClientCallsARealServer(): void
    {
        $this->app->instance(PsoSettings::class, PsoSettings::fromEnvironment(['PSO_SERVICE_NAME' => 'shop', 'PSO_UPSTREAM_ORDERS' => '127.0.0.1:18089', 'PSO_UPSTREAM_ORDERS_TLS' => 'false']));
        $client = $this->app->make(OrdersClient::class);
        $listed = $client->ordersList(status: 'OPEN', page: 2, paid: true);
        $one = $client->ordersGet('a/b');
        $created = $client->ordersCreate(new CreateOrder(lines: [new OrderLine(sku: 'A-1', quantity: 2)]));
        $noted = $client->ordersNote($one->id, 'hello');
        $deleted = $client->ordersDelete($one->id);
        $kind = null; $status = null;
        try { $client->ordersGet('missing'); } catch (UpstreamException $e) { $kind = $e->kind; $status = $e->upstreamStatus; }
        self::assertSame($one->id, $created->id);
        self::assertSame(OrderStatus::OPEN, $noted->status);
        self::assertNull($deleted);
        $seen = array_map(static fn (string $l) => json_decode($l, true), array_values(array_filter(explode("\\n", (string) file_get_contents('/tmp/seen.jsonl')))));
        file_put_contents('/h/report.json', json_encode(['checks' => ['count' => count($listed), 'status' => $listed[0]->status->value, 'total' => $one->total, 'version' => $one->version,
            'tax' => $one->tax, 'placedOn' => $one->placedOn?->format('Y-m-d'), 'note' => $one->note, 'sku' => $one->lines[0]->sku, 'quantity' => $one->lines[0]->quantity,
            'kind' => $kind, 'upstreamStatus' => $status, 'createdAt' => $one->createdAt->format(DATE_ATOM)], 'seen' => $seen]));
    }
}
`);
  const r = await runAsync("docker", ["run", "--rm", "-v", `${dockerPath(repo)}:/repo`, "-v", `${dockerPath(ws.dir("shop"))}:/svc:ro`, "-v", `${dockerPath(h)}:/h`, "-w", "/h", PHP_IMAGE,
    "php", "/repo/dependency/php/pso-laravel/vendor/bin/phpunit", "--bootstrap", "/h/bootstrap.php", "--do-not-cache-result", "--display-phpunit-deprecations", "/h/GeneratedClientTest.php"], { timeout: 280_000 });
  assert.equal(r.code, 0, r.stdout.slice(-6000) + r.stderr.slice(-3000));
  assert.match(r.stdout, /^OK\b/m, r.stdout);
  const report = JSON.parse(readFileSync(join(h, "report.json"), "utf8"));
  assert.deepEqual({ ...report.checks, createdAt: undefined }, { ...EXPECTED_CHECKS, createdAt: undefined });
  assert.equal(report.checks.createdAt, "2026-12-01T10:00:00+00:00");
  assert.deepEqual(seenOf(report.seen), EXPECTED_SEEN);
});

const DOTNET_IMAGE = "mcr.microsoft.com/dotnet/sdk:10.0.404-noble";
const dotnetSkip = hasImage(DOTNET_IMAGE) ? false : `Docker image ${DOTNET_IMAGE} not found`;
test("ASP.NET Core: the generated service (Program.cs registration + generated files) compiles, the client from DI calls a real Kestrel server through IPsoServiceClient", { skip: dotnetSkip, timeout: 900_000 }, async () => {
  const ws = await workspace();
  await ws.ok("make:client", "orders", "--service", "billing");
  const svc = ws.dir("billing");
  const line = readFileSync(join(svc, "src", "Billing", "Program.cs"), "utf8").split(/\r?\n/).find((l) => l.includes("Billing.Clients.OrdersClient"))!;
  const h = join(ws.root, "harness"); mkdirSync(h, { recursive: true });
  writeFileSync(join(h, "order.json"), JSON.stringify(ORDER));
  writeFileSync(join(h, "nuget.config"), `<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <clear />
    <add key="nuget.org" value="https://api.nuget.org/v3/index.json" />
    <add key="pso" value="../billing/.pso/vendor/nuget" />
  </packageSources>
  <packageSourceMapping>
    <packageSource key="pso"><package pattern="Pso.*" /></packageSource>
    <packageSource key="nuget.org"><package pattern="*" /></packageSource>
  </packageSourceMapping>
</configuration>
`);
  writeFileSync(join(h, "Harness.csproj"), `<Project Sdk="Microsoft.NET.Sdk.Web">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>enable</Nullable>
    <ImplicitUsings>enable</ImplicitUsings>
    <TreatWarningsAsErrors>true</TreatWarningsAsErrors>
    <NuGetAudit>false</NuGetAudit>
  </PropertyGroup>
  <ItemGroup>
    <ProjectReference Include="../billing/src/Billing/Billing.csproj" />
  </ItemGroup>
</Project>
`);
  writeFileSync(join(h, "Entry.cs"), `using System.Globalization;
using System.Text.Json;
using Billing.Clients;
using Billing.Clients.Orders;
using Microsoft.AspNetCore.Http.Features;
using Pso;
using Pso.Http;

namespace Harness;

public static class Entry
{
    public static async Task<int> Main()
    {
        var order = await File.ReadAllTextAsync("order.json");
        var seen = new List<object>();
        var upstream = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Development" });
        upstream.Logging.ClearProviders();
        upstream.WebHost.UseKestrel().UseUrls("http://127.0.0.1:0");
        await using var server = upstream.Build();
        server.Run(async ctx =>
        {
            var target = ctx.Features.Get<IHttpRequestFeature>()!.RawTarget;
            var body = await new StreamReader(ctx.Request.Body).ReadToEndAsync();
            lock (seen) seen.Add(new { method = ctx.Request.Method, url = target, body });
            if (ctx.Request.Method == "DELETE") { ctx.Response.StatusCode = 204; return; }
            if (target == "/orders/missing") { ctx.Response.StatusCode = 404; ctx.Response.ContentType = "application/problem+json"; await ctx.Response.WriteAsync("{\\"title\\":\\"Not Found\\",\\"status\\":404}"); return; }
            ctx.Response.StatusCode = ctx.Request.Method == "POST" ? 201 : 200;
            ctx.Response.ContentType = "application/json";
            await ctx.Response.WriteAsync(ctx.Request.Method == "GET" && ctx.Request.Path == "/orders" ? "[" + order + "]" : order);
        });
        await server.StartAsync();
        var port = new Uri(server.Urls.First()).Port;

        var builder = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Development" });
        builder.Logging.ClearProviders();
        builder.AddPso(PsoSettings.FromEnvironment(new Dictionary<string, string> { ["PSO_SERVICE_NAME"] = "billing", ["PSO_UPSTREAM_ORDERS"] = $"127.0.0.1:{port}", ["PSO_UPSTREAM_ORDERS_TLS"] = "false" }));
        ${line.trim()}
        await using var app = builder.Build();
        var client = app.Services.GetRequiredService<OrdersClient>();

        var listed = await client.OrdersListAsync(status: "OPEN", page: 2, paid: true);
        var one = await client.OrdersGetAsync("a/b");
        var created = await client.OrdersCreateAsync(new CreateOrder { Lines = [new OrderLine { Sku = "A-1", Quantity = 2 }] });
        var noted = await client.OrdersNoteAsync(one.Id, "hello");
        var deleted = await client.OrdersDeleteAsync(one.Id);
        string? kind = null; int? status = null;
        try { await client.OrdersGetAsync("missing"); } catch (PsoUpstreamException e) { kind = e.Kind; status = e.UpstreamStatus; }
        if (created.Id != one.Id || noted.Status != OrderStatus.OPEN || deleted is not null) return 2;
        var checks = new Dictionary<string, object?>
        {
            ["count"] = listed.Count, ["status"] = listed[0].Status.ToString(), ["total"] = one.Total.ToString(CultureInfo.InvariantCulture), ["version"] = one.Version,
            ["tax"] = one.Tax?.ToString(CultureInfo.InvariantCulture), ["placedOn"] = one.PlacedOn?.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture), ["note"] = one.Note,
            ["sku"] = one.Lines[0].Sku, ["quantity"] = one.Lines[0].Quantity, ["kind"] = kind, ["upstreamStatus"] = status,
            ["createdAt"] = one.CreatedAt.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture),
        };
        await File.WriteAllTextAsync("report.json", JsonSerializer.Serialize(new { checks, seen }));
        await server.StopAsync();
        return 0;
    }
}
`);
  const r = await runAsync("docker", ["run", "--rm", "-v", `${dockerPath(ws.root)}:/w`, "-v", "pso-nuget-cache:/root/.nuget/packages", "-w", "/w/harness", "-e", "DOTNET_CLI_TELEMETRY_OPTOUT=1", "-e", "DOTNET_NOLOGO=1", DOTNET_IMAGE,
    "dotnet", "run", "-p:NuGetAudit=false"], { timeout: 880_000 });
  assert.equal(r.code, 0, r.stdout.slice(-8000) + r.stderr.slice(-3000));
  const report = JSON.parse(readFileSync(join(h, "report.json"), "utf8"));
  assert.deepEqual({ ...report.checks, createdAt: undefined }, { ...EXPECTED_CHECKS, createdAt: undefined });
  assert.equal(report.checks.createdAt, "2026-12-01T10:00:00Z");
  assert.deepEqual(seenOf(report.seen), EXPECTED_SEEN);
});
