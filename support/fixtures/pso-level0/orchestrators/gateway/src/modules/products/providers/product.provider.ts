import { HttpError, Injectable, UpstreamCallError, UpstreamClient } from "@pso/http";
import { PRODUCT_SERVICE, type ProductPageRecord, type ProductQuery, type ProductRecord, type ProductWrite } from "../contracts/product.contract";

/**
 * Talks to the microservice that owns products. UpstreamClient resolves "products" through PSO service discovery (the workspace
 * declaration, no URL here), applies its endpoint prefix, uses its TLS / mutual TLS material, carries the correlation id and the
 * trace, and sends the caller's token ("caller" credentials) so the service authorizes the same user again.
 *
 * Downstream outcomes the client can act on are translated into this API's problems (404, 409, 400 with the service's safe detail);
 * everything else (timeout, unavailable, TLS) is left to the framework, which answers a stable 502/503/504 problem.
 */
@Injectable()
export class ProductProvider {
  constructor(private readonly client: UpstreamClient) {}

  list(query: ProductQuery): Promise<ProductPageRecord> {
    return translate(this.client.get<ProductPageRecord>(PRODUCT_SERVICE, "/products", { query: { ...query }, credentials: "caller" }));
  }

  find(id: string): Promise<ProductRecord> {
    return translate(this.client.get<ProductRecord>(PRODUCT_SERVICE, "/products/:id", { params: { id }, credentials: "caller" }));
  }

  create(body: ProductWrite): Promise<ProductRecord> {
    return translate(this.client.post<ProductRecord>(PRODUCT_SERVICE, "/products", body, { credentials: "caller" }));
  }

  update(id: string, body: ProductWrite): Promise<ProductRecord> {
    return translate(this.client.put<ProductRecord>(PRODUCT_SERVICE, "/products/:id", body, { params: { id }, credentials: "caller" }));
  }

  async delete(id: string): Promise<void> {
    await translate(this.client.delete<unknown>(PRODUCT_SERVICE, "/products/:id", { params: { id }, credentials: "caller" }));
  }
}

async function translate<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (e) {
    if (e instanceof UpstreamCallError && e.kind === "status") {
      const detail = e.problem?.detail;
      if (e.status === 404) throw new HttpError(404, "not_found", detail ? { detail } : {});
      if (e.status === 409) throw new HttpError(409, "conflict", detail ? { detail } : {});
      if (e.status === 400) throw new HttpError(400, "bad_request", detail ? { detail } : {});
    }
    throw e;
  }
}
