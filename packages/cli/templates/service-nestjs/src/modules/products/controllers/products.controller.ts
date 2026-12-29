import { Body, Controller, Delete, Get, Param, Post, Put, Query } from "@nestjs/common";
import { created, noContent } from "@pso/http";
import { check, uuid } from "@pso/nestjs";
import { RequireScopes } from "@pso/security";
import { ProductRequest } from "../dto/request/product.dto";
import { ProductsService } from "../services/products.service";

/**
 * The endpoints of products, under the service prefix. Every route says who may call it (a route that does not stops the start), and
 * every value is checked before the method runs. Declare a fixed path (`@Get("summary")`) before `@Get(":id")`: the first match answers.
 */
@Controller("products")
export class ProductsController {
  constructor(private readonly products: ProductsService) {}

  @Get()
  @RequireScopes("products:read")
  list(
    @Query("sku", check({ maxLength: 64 })) sku: string | undefined,
    @Query("name", check({ maxLength: 120 })) name: string | undefined,
    @Query("active", check({ type: "boolean" })) active: boolean | undefined,
    @Query("page", check({ type: "integer", min: 0, default: 0 })) page: number,
    @Query("size", check({ type: "integer", min: 1, max: 100, default: 20 })) size: number,
    @Query("sort", check({ maxLength: 40 })) sort: string | undefined,
  ) {
    return this.products.list({ sku, name, active, page, size, sort });
  }

  @Get(":id")
  @RequireScopes("products:read")
  find(@Param("id", uuid()) id: string) {
    return this.products.find(id);
  }

  @Post()
  @RequireScopes("products:write")
  async create(@Body() body: ProductRequest) {
    const product = await this.products.create(body);
    return created(product, `products/${product.id}`);
  }

  @Put(":id")
  @RequireScopes("products:write")
  update(@Param("id", uuid()) id: string, @Body() body: ProductRequest) {
    return this.products.update(id, body);
  }

  @Delete(":id")
  @RequireScopes("products:write")
  async remove(@Param("id", uuid()) id: string) {
    await this.products.remove(id);
    return noContent();
  }
}
