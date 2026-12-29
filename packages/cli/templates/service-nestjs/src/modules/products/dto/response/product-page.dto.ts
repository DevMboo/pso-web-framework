import type { ProductResponse } from "./product.dto";

/** One page of the list: the stable shape of every PSO list. */
export interface ProductPageResponse {
  items: ProductResponse[];
  page: number;
  size: number;
  totalItems: number;
  totalPages: number;
}
