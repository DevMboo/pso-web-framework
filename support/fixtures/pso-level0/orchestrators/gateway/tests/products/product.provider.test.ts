import { test } from "node:test";
import { HttpError } from "@pso/http";
import { assertMatches, assertRejects } from "@pso/testing";
import { fakeUpstreams } from "@pso/testing/http";
import { PRODUCT_SERVICE } from "../../src/modules/products/contracts/product.contract";
import { ProductProvider } from "../../src/modules/products/providers/product.provider";

// PSO Testing: the provider against a test double of UpstreamClient (no network, no running microservice). Arrange the service's
// answer, act through the provider, assert the call it made and what this API answers.
const SERVICE = PRODUCT_SERVICE;
const id = "7b7b0c39-0f3b-4b52-8c6b-1d7b4ce9f001";

test("find asks the owning service for exactly that record", async () => {
  const upstream = fakeUpstreams().on(SERVICE, "GET", "/products/:id").reply(200, { id: "7b7b0c39-0f3b-4b52-8c6b-1d7b4ce9f001", sku: "KB-100", name: "KB-100", description: "KB-100", price: "12.50", active: true, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" });
  const record = await new ProductProvider(upstream.asClient()).find(id);
  upstream.assertCalled(SERVICE, "GET", `/products/${id}`);
  assertMatches(record, { id });
});

test("a 404 problem of the service becomes this API's 404", async () => {
  const upstream = fakeUpstreams().on(SERVICE, "GET", "/products/:id").problem(404, { title: "Not Found", detail: "no such record" });
  const e = await assertRejects(() => new ProductProvider(upstream.asClient()).find(id), HttpError);
  assertMatches(e as Record<string, unknown>, { status: 404, detail: "no such record" });
});

test("a 409 problem of the service (a duplicate) becomes this API's 409", async () => {
  const upstream = fakeUpstreams().on(SERVICE, "POST", "/products").problem(409, { title: "Conflict" });
  const body = { sku: "KB-100", name: "KB-100", description: "KB-100", price: "12.50", active: true };
  const e = await assertRejects(() => new ProductProvider(upstream.asClient()).create(body as never), HttpError);
  assertMatches(e as Record<string, unknown>, { status: 409 });
});
