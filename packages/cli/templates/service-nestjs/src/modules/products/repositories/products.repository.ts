import { Injectable } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { QueryFailedError, Repository } from "typeorm";
import type { ProductSearch } from "../contracts/products.contract";
import { ProductEntity } from "../entities/product.entity";

export type SaveResult = "saved" | "duplicate" | "stale";

/** Every query on `products`. The answers say what happened; what it means for the caller is decided in the service. */
@Injectable()
export class ProductsRepository {
  constructor(@InjectRepository(ProductEntity) private readonly table: Repository<ProductEntity>) {}

  async search(q: ProductSearch): Promise<{ rows: ProductEntity[]; total: number }> {
    const query = this.table.createQueryBuilder("p");
    if (q.sku) query.andWhere("p.sku = :sku", { sku: q.sku });
    // % and _ typed by a person are text, not wildcards
    if (q.name) query.andWhere("p.name ILIKE :name", { name: `%${q.name.replace(/[\\%_]/g, "\\$&")}%` });
    if (q.active !== undefined) query.andWhere("p.active = :active", { active: q.active });
    // ties are broken by id: a page never repeats or skips a row
    query.orderBy(`p.${q.sortBy}`, q.descending ? "DESC" : "ASC").addOrderBy("p.id", "ASC").offset(q.offset).limit(q.limit);
    const [rows, total] = await query.getManyAndCount();
    return { rows, total };
  }

  find(id: string): Promise<ProductEntity | null> {
    return this.table.findOneBy({ id });
  }

  insert(product: ProductEntity): Promise<SaveResult> {
    return unique(async () => {
      await this.table.insert(product);
      return "saved";
    });
  }

  /** Writes only over the version that was read: a change made in between is never lost. */
  update(product: ProductEntity): Promise<SaveResult> {
    const { id, version, createdAt: _createdAt, ...changes } = product;
    return unique(async () => {
      const result = await this.table.createQueryBuilder().update().set({ ...changes, version: () => "version + 1" })
        .where("id = :id AND version = :version", { id, version }).execute();
      return result.affected ? "saved" : "stale";
    });
  }

  async delete(id: string): Promise<boolean> {
    return ((await this.table.delete({ id })).affected ?? 0) > 0;
  }
}

/** uk_products_sku decides, so two requests at the same moment cannot both take a sku. */
async function unique(write: () => Promise<SaveResult>): Promise<SaveResult> {
  try {
    return await write();
  } catch (e) {
    if (e instanceof QueryFailedError && (e.driverError as { code?: string }).code === "23505") return "duplicate";
    throw e;
  }
}
