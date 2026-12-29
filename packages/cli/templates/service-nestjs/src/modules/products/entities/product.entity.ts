import { Column, Entity, PrimaryColumn } from "typeorm";

/** A row of `products`. The table is created by migrations/V1__create_products.sql: TypeORM never changes the schema. */
@Entity({ name: "products" })
export class ProductEntity {
  @PrimaryColumn({ type: "uuid" })
  id!: string;

  @Column({ type: "varchar", length: 64 })
  sku!: string;

  @Column({ type: "varchar", length: 120 })
  name!: string;

  @Column({ type: "text", nullable: true })
  description!: string | null;

  /** numeric(12,2): PostgreSQL gives it as text, so its exact value is kept */
  @Column({ type: "numeric", precision: 12, scale: 2 })
  price!: string;

  @Column({ type: "boolean" })
  active!: boolean;

  @Column({ type: "timestamptz", name: "created_at" })
  createdAt!: Date;

  @Column({ type: "timestamptz", name: "updated_at" })
  updatedAt!: Date;

  /** the optimistic lock; it never leaves the service */
  @Column({ type: "bigint" })
  version!: string;
}
