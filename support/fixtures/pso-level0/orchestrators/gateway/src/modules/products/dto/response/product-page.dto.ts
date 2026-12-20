import { ArrayOf, Dto, IntegerField, Required } from "@pso/http";
import { ProductResponse } from "./product.dto";

/** One page of products: the items and where the page is in the whole result. */
@Dto()
export class ProductPageResponse {
  @Required() @ArrayOf(ProductResponse)
  items!: ProductResponse[];

  @Required() @IntegerField()
  page!: number;

  @Required() @IntegerField()
  size!: number;

  @Required() @IntegerField()
  totalItems!: number;

  @Required() @IntegerField()
  totalPages!: number;
}
