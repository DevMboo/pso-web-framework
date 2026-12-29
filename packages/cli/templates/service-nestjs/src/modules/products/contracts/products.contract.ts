/** The fields the list can be sorted by. */
export const PRODUCT_SORT_FIELDS = ["createdAt", "name", "price", "sku"] as const;
export type ProductSortField = (typeof PRODUCT_SORT_FIELDS)[number];

/** What a client may ask of the list, as the controller receives it. */
export interface ProductQuery {
  sku?: string;
  name?: string;
  active?: boolean;
  page: number;
  size: number;
  sort?: string;
}

/** The same question once the service checked it: what the repository answers. */
export interface ProductSearch {
  sku?: string;
  name?: string;
  active?: boolean;
  offset: number;
  limit: number;
  sortBy: ProductSortField;
  descending: boolean;
}
