import { Injectable } from "@pso/http";
import type { ProductQuery, ProductWrite } from "../contracts/product.contract";
import type { CreateProductDto } from "../dto/request/create-product.dto";
import type { UpdateProductDto } from "../dto/request/update-product.dto";
import type { ProductPageResponse } from "../dto/response/product-page.dto";
import type { ProductResponse } from "../dto/response/product.dto";
import { toProductPage, toProductResponse } from "../mappers/product.mapper";
import { ProductProvider } from "../providers/product.provider";

/**
 * The operations of this module. It coordinates (call the provider, map the answer); it does not persist anything and does not
 * repeat rules the microservice owns (uniqueness, existence): those answers come back as problems and pass through.
 */
@Injectable()
export class ProductService {
  constructor(private readonly provider: ProductProvider) {}

  async list(query: ProductQuery): Promise<ProductPageResponse> {
    return toProductPage(await this.provider.list(query));
  }

  async find(id: string): Promise<ProductResponse> {
    return toProductResponse(await this.provider.find(id));
  }

  async create(body: CreateProductDto): Promise<ProductResponse> {
    return toProductResponse(await this.provider.create(toWrite(body)));
  }

  async update(id: string, body: UpdateProductDto): Promise<ProductResponse> {
    return toProductResponse(await this.provider.update(id, toWrite(body)));
  }

  async remove(id: string): Promise<void> {
    await this.provider.delete(id);
  }
}

/** the validated body, field by field (a validated DTO has no other properties; copying keeps the contract explicit) */
function toWrite(body: CreateProductDto | UpdateProductDto): ProductWrite {
  return { sku: body.sku, name: body.name, description: body.description, price: body.price, active: body.active };
}
