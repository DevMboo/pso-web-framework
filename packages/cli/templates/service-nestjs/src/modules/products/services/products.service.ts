import { randomUUID } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { HttpError } from "@pso/http";
import { PRODUCT_SORT_FIELDS, type ProductQuery, type ProductSortField } from "../contracts/products.contract";
import type { ProductRequest } from "../dto/request/product.dto";
import type { ProductPageResponse } from "../dto/response/product-page.dto";
import type { ProductResponse } from "../dto/response/product.dto";
import type { ProductEntity } from "../entities/product.entity";
import { toProductPage, toProductResponse } from "../mappers/products.mapper";
import { ProductsRepository, type SaveResult } from "../repositories/products.repository";

/** The rules of products: a sku is unique, a change never overwrites another one, a list is always sorted. */
@Injectable()
export class ProductsService {
  constructor(private readonly products: ProductsRepository) {}

  async list(q: ProductQuery): Promise<ProductPageResponse> {
    const { sort, page, size, ...filters } = q;
    const { rows, total } = await this.products.search({ ...filters, ...parseSort(sort), offset: page * size, limit: size });
    return toProductPage(rows, total, page, size);
  }

  async find(id: string): Promise<ProductResponse> {
    return toProductResponse(await this.load(id));
  }

  async create(body: ProductRequest): Promise<ProductResponse> {
    const now = new Date();
    const product: ProductEntity = {
      id: randomUUID(), sku: body.sku, name: body.name, description: body.description ?? null, price: body.price,
      active: body.active ?? true, createdAt: now, updatedAt: now, version: "0",
    };
    accepted(await this.products.insert(product), product);
    return toProductResponse(product);
  }

  async update(id: string, body: ProductRequest): Promise<ProductResponse> {
    const current = await this.load(id);
    const product: ProductEntity = {
      ...current, sku: body.sku, name: body.name, description: body.description ?? null, price: body.price,
      active: body.active ?? current.active, updatedAt: new Date(),
    };
    accepted(await this.products.update(product), product);
    return toProductResponse(product);
  }

  async remove(id: string): Promise<void> {
    if (!(await this.products.delete(id))) throw notFound(id);
  }

  private async load(id: string): Promise<ProductEntity> {
    const product = await this.products.find(id);
    if (!product) throw notFound(id);
    return product;
  }
}

const notFound = (id: string): HttpError => new HttpError(404, "not_found", { detail: `product ${id} does not exist` });

function accepted(result: SaveResult, product: ProductEntity): void {
  if (result === "duplicate") throw new HttpError(409, "conflict", { detail: `a product with sku ${product.sku} already exists` });
  if (result === "stale") throw new HttpError(409, "conflict", { detail: "the product was changed by another request; read it again and retry" });
}

function parseSort(sort = "createdAt,desc"): { sortBy: ProductSortField; descending: boolean } {
  const [field, direction = "asc", ...rest] = sort.trim().split(",");
  const refuse = (detail: string): HttpError => new HttpError(400, "bad_request", { detail });
  if (rest.length) throw refuse("sort is field or field,asc or field,desc");
  const sortBy = PRODUCT_SORT_FIELDS.find((f) => f === field);
  if (!sortBy) throw refuse(`sort must be one of ${PRODUCT_SORT_FIELDS.join(", ")}`);
  if (direction !== "asc" && direction !== "desc") throw refuse("the sort direction must be asc or desc");
  return { sortBy, descending: direction === "desc" };
}
