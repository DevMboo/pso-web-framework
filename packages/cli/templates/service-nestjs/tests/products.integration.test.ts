import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getDataSourceToken } from "@nestjs/typeorm";
import { createService, type PsoNestService } from "@pso/nestjs";
import { modules } from "../src/modules";
import type { ProductEntity } from "../src/modules/products/entities/product.entity";
import { ProductsRepository } from "../src/modules/products/repositories/products.repository";

// The repository against a real PostgreSQL, with the service's own migrations. Set PSO_DB_HOST, PSO_DB_NAME, PSO_DB_USER and
// PSO_DB_PASSWORD of a database for tests, then: pso test --service {{name}} --type integration
const skip = process.env["PSO_DB_HOST"] ? false : "PSO_DB_HOST is not set";
const mark = `IT-${randomUUID().slice(0, 8).toUpperCase()}`;
let service: PsoNestService | undefined, products: ProductsRepository;

before(async () => {
  if (skip) return;
  service = await createService({ modules, projectDir: join(__dirname, ".."), env: { ...process.env, PSO_ENV: "test", PSO_SERVICE_NAME: "{{name}}", PORT: "0", HOST: "127.0.0.1", PSO_LOG_LEVEL: "silent" } });
  await service.app.init();
  products = service.app.get(ProductsRepository, { strict: false });
});
after(async () => {
  if (service) await service.app.get(getDataSourceToken(), { strict: false }).query("DELETE FROM products WHERE sku LIKE $1", [`${mark}%`]);
  await service?.close();
});

const product = (n: number, o: Partial<ProductEntity> = {}): ProductEntity => ({
  id: randomUUID(), sku: `${mark}-${n}`, name: `${mark} 100% cotton_${n}`, description: null, price: `${n}.10`, active: true, createdAt: new Date(), updatedAt: new Date(), version: "0", ...o,
});

test("rows keep their exact values, and a sku is taken once", { skip }, async () => {
  const p = product(1, { price: "9999999999.99" });
  assert.equal(await products.insert(p), "saved");
  assert.deepEqual({ ...(await products.find(p.id)) }, p);
  assert.equal(await products.insert(product(1)), "duplicate");
});

test("an update applies only to the version that was read", { skip }, async () => {
  const p = product(2);
  await products.insert(p);
  assert.equal(await products.update({ ...p, name: "first" }), "saved");
  assert.equal(await products.update({ ...p, name: "second" }), "stale");
  assert.equal((await products.find(p.id))?.name, "first");
  assert.equal(await products.delete(p.id), true);
  assert.equal(await products.delete(p.id), false);
});

test("the search filters, sorts and pages in the database; % and _ are text", { skip }, async () => {
  for (const n of [3, 4, 5]) await products.insert(product(n));
  const base = { sortBy: "price", descending: true, offset: 0, limit: 2 } as const;
  const found = await products.search({ ...base, name: `${mark.toLowerCase()} 100% COTTON_` });
  assert.equal(found.total, 4);
  assert.equal(found.rows.length, 2);
  assert.equal((await products.search({ ...base, name: `${mark} 100_` })).total, 0);
  assert.deepEqual((await products.search({ ...base, sku: `${mark}-4` })).rows.map((r) => r.price), ["4.10"]);
});
