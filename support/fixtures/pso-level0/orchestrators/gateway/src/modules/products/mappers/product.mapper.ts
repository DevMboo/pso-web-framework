import type { ProductPageRecord, ProductRecord } from "../contracts/product.contract";
import type { ProductPageResponse } from "../dto/response/product-page.dto";
import type { ProductResponse } from "../dto/response/product.dto";

/**
 * Microservice record -> public response. Only the fields of the public contract are copied: anything else the service might add
 * later (an internal flag, a version) does not leak through the orchestrator by accident.
 */
export function toProductResponse(record: ProductRecord): ProductResponse {
  return {
    id: record.id,
    sku: record.sku,
    name: record.name,
    description: record.description ?? null,
    price: record.price,
    active: record.active,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function toProductPage(page: ProductPageRecord): ProductPageResponse {
  return { items: page.items.map(toProductResponse), page: page.page, size: page.size, totalItems: page.totalItems, totalPages: page.totalPages };
}
