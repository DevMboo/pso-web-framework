import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createTestService, type TestResponse, type TestService } from "@pso/nestjs/testing";
import { TestIssuer } from "@pso/testing/security";
import { modules } from "../src/modules";
import type { ProductSearch } from "../src/modules/products/contracts/products.contract";
import type { ProductEntity } from "../src/modules/products/entities/product.entity";
import { ProductsRepository, type SaveResult } from "../src/modules/products/repositories/products.repository";

// The products API with real tokens of a test identity provider; only the repository is replaced (products.integration.test.ts runs
// the real one against PostgreSQL).
class InMemoryProducts {
  rows = new Map<string, ProductEntity>();
  asked?: ProductSearch;
  changedByAnother = false;

  async search(q: ProductSearch) { this.asked = q; const rows = [...this.rows.values()]; return { rows: rows.slice(q.offset, q.offset + q.limit), total: rows.length }; }
  async find(id: string) { return this.rows.get(id) ?? null; }
  async insert(p: ProductEntity): Promise<SaveResult> { if (this.taken(p)) return "duplicate"; this.rows.set(p.id, p); return "saved"; }
  async update(p: ProductEntity): Promise<SaveResult> { if (this.changedByAnother) return "stale"; if (this.taken(p)) return "duplicate"; this.rows.set(p.id, p); return "saved"; }
  async delete(id: string) { return this.rows.delete(id); }
  private taken(p: ProductEntity) { return [...this.rows.values()].some((r) => r.sku === p.sku && r.id !== p.id); }
}

const PATH = "{{prefix}}/products";
const MISSING = "3f2b8c1e-5d4a-4f6b-9a7c-1e2d3c4b5a69";
const BODY = { sku: "MUG-01", name: "Mug", price: "12.5" };
let issuer: TestIssuer, service: TestService, products: InMemoryProducts, write: string, read: string;

before(async () => {
  issuer = new TestIssuer({ audience: "{{name}}" });
  await issuer.serve();
  products = new InMemoryProducts();
  service = await createTestService({ modules, env: { PSO_SERVICE_NAME: "{{name}}", PSO_SERVICE_PREFIX: "{{prefix}}", ...issuer.env() }, replace: [[ProductsRepository, products]] });
  read = issuer.token({ sub: "ana", scopes: ["products:read"] });
  write = issuer.token({ sub: "ana", scopes: ["products:read", "products:write"] });
});
after(async () => { await service?.close(); await issuer?.close(); });
beforeEach(() => { products.rows.clear(); products.changedByAnother = false; });

async function problem(r: TestResponse, status: number, detail?: string): Promise<Record<string, unknown>> {
  const p = await r.json() as Record<string, unknown>;
  assert.equal(r.status, status, JSON.stringify(p));
  assert.match(r.headers.get("content-type") ?? "", /^application\/problem\+json/);
  if (detail) assert.equal(p["detail"], detail);
  return p;
}
const create = async (body: object = BODY) => (await service.request("POST", PATH, { token: write, body })).json() as Promise<Record<string, string>>;

test("401 without a valid token, 403 without the scope", async () => {
  await problem(await service.request("GET", PATH), 401);
  await problem(await service.request("GET", PATH, { token: "not-a-token" }), 401);
  await problem(await service.request("POST", PATH, { token: read, body: BODY }), 403);
  assert.equal(products.rows.size, 0);
});

test("a product is created, read, replaced and removed", async () => {
  const r = await service.request("POST", PATH, { token: write, body: { ...BODY, sku: "  MUG-01 " } });
  assert.equal(r.status, 201);
  const made = await r.json() as Record<string, string>;
  assert.equal(r.headers.get("location"), `${PATH}/${made["id"]}`);
  assert.deepEqual({ ...made, id: "", createdAt: "", updatedAt: "" }, { id: "", sku: "MUG-01", name: "Mug", description: null, price: "12.50", active: true, createdAt: "", updatedAt: "" });

  const url = `${PATH}/${made["id"]}`;
  const changed = await service.request("PUT", url, { token: write, body: { ...BODY, price: 9, active: false } });
  assert.equal(changed.status, 200);
  assert.equal((await changed.json() as Record<string, string>)["price"], "9.00");
  const kept = await service.request("PUT", url, { token: write, body: BODY });
  assert.equal((await kept.json() as Record<string, unknown>)["active"], false, "an update without active keeps it");
  assert.equal((await service.request("GET", url, { token: read })).status, 200);
  assert.equal((await service.request("DELETE", url, { token: write })).status, 204);
  await problem(await service.request("GET", url, { token: read }), 404, `product ${made["id"]} does not exist`);
});

test("400 lists every broken rule", async () => {
  const p = await problem(await service.request("POST", PATH, { token: write, body: { sku: "x", price: "1.999", version: 1 } }), 400);
  const text = JSON.stringify(p["errors"]);
  for (const field of ["sku", "name", "price", "version"]) assert.match(text, new RegExp(`"${field}"`));
  await problem(await service.request("GET", `${PATH}/42`, { token: read }), 400);
  await problem(await service.request("GET", `${PATH}?size=101`, { token: read }), 400);
  await problem(await service.request("GET", `${PATH}?sort=version`, { token: read }), 400, "sort must be one of createdAt, name, price, sku");
  await problem(await service.request("GET", `${PATH}?sort=name,up`, { token: read }), 400, "the sort direction must be asc or desc");
});

test("404 for a product that does not exist", async () => {
  for (const [method, body] of [["GET", undefined], ["PUT", BODY], ["DELETE", undefined]] as const) {
    await problem(await service.request(method, `${PATH}/${MISSING}`, { token: write, body }), 404, `product ${MISSING} does not exist`);
  }
});

test("409 for a sku in use and for a product someone else changed", async () => {
  const { id } = await create();
  await problem(await service.request("POST", PATH, { token: write, body: BODY }), 409, "a product with sku MUG-01 already exists");
  products.changedByAnother = true;
  await problem(await service.request("PUT", `${PATH}/${id}`, { token: write, body: BODY }), 409, "the product was changed by another request; read it again and retry");
});

test("the list has pages, and asks the repository for exactly what the caller asked", async () => {
  for (const sku of ["AAA", "BBB", "CCC"]) await create({ ...BODY, sku });
  const page = await (await service.request("GET", `${PATH}?page=1&size=2&sort=price,desc&name=m%25&active=true`, { token: read })).json() as Record<string, unknown>;
  assert.deepEqual({ ...page, items: (page["items"] as unknown[]).length }, { items: 1, page: 1, size: 2, totalItems: 3, totalPages: 2 });
  assert.deepEqual({ ...products.asked }, { sku: undefined, name: "m%", active: true, sortBy: "price", descending: true, offset: 2, limit: 2 });
});
