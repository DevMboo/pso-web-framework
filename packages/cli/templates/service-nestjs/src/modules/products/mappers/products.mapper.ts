import type { ProductPageResponse } from "../dto/response/product-page.dto";
import type { ProductResponse } from "../dto/response/product.dto";
import type { ProductEntity } from "../entities/product.entity";

/** Row -> response, field by field: a new column is not published by accident. */
export function toProductResponse(p: ProductEntity): ProductResponse {
  return {
    id: p.id,
    sku: p.sku,
    name: p.name,
    description: p.description,
    price: twoDecimals(p.price),
    active: p.active,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

export function toProductPage(rows: ProductEntity[], total: number, page: number, size: number): ProductPageResponse {
  return { items: rows.map(toProductResponse), page, size, totalItems: total, totalPages: Math.ceil(total / size) };
}

/** "49.9" -> "49.90", on the text: a floating point number would lose cents */
function twoDecimals(amount: string): string {
  const [whole = "0", cents = ""] = amount.split(".");
  return `${whole.replace(/^0+(?=\d)/, "")}.${cents.padEnd(2, "0")}`;
}
