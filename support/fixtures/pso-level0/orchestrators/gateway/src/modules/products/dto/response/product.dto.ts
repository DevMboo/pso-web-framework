import { BooleanField, Dto, IsoDate, Nullable, Required, StringField, Uuid } from "@pso/http";

/** A product as this API returns it (ROUTES.pso.ts publishes it as the response contract for typed frontends). */
@Dto()
export class ProductResponse {
  @Required() @Uuid()
  id!: string;

  @Required() @StringField()
  sku!: string;

  @Required() @StringField()
  name!: string;

  @Required() @StringField() @Nullable()
  description!: string | null;

  @Required() @StringField()
  price!: string;

  @Required() @BooleanField()
  active!: boolean;

  @Required() @IsoDate()
  createdAt!: string;

  @Required() @IsoDate()
  updatedAt!: string;
}
