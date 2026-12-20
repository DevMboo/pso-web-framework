import { test } from "node:test";
import assert from "node:assert/strict";
import { toProductPage, toProductResponse } from "../../src/modules/products/mappers/product.mapper";

test("the public response carries exactly the contract fields", () => {
  const record = { ...{ id: "7b7b0c39-0f3b-4b52-8c6b-1d7b4ce9f001", sku: "KB-100", name: "KB-100", description: "KB-100", price: "12.50", active: true, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }, internalFlag: true } as never;
  const out = toProductResponse(record) as unknown as Record<string, unknown>;
  assert.equal(out["internalFlag"], undefined, "fields outside the contract never leak");
  assert.deepEqual(Object.keys(out).sort(), ["createdAt", "id", "updatedAt", "sku", "name", "description", "price", "active"].sort());
});

test("a page keeps its position and maps every item", () => {
  const page = toProductPage({ items: [{ id: "7b7b0c39-0f3b-4b52-8c6b-1d7b4ce9f001", sku: "KB-100", name: "KB-100", description: "KB-100", price: "12.50", active: true, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }], page: 2, size: 10, totalItems: 21, totalPages: 3 });
  assert.deepEqual([page.items.length, page.page, page.size, page.totalItems, page.totalPages], [1, 2, 10, 21, 3]);
});
