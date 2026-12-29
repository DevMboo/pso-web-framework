import { BooleanField, Dto, MaxLength, Message, MinLength, Nullable, Optional, Pattern, Required, StringField } from "@pso/http";
import { DecimalText, Trimmed } from "@pso/nestjs";

/**
 * The body of POST /products and PUT /products/:id. It is checked before the controller runs: a violation is a 400 problem that lists
 * every field, and a member that is not here is refused.
 */
@Dto()
export class ProductRequest {
  @Required() @StringField() @Trimmed() @MinLength(3) @MaxLength(64) @Pattern(/^[A-Z0-9][A-Z0-9-]*[A-Z0-9]$/)
  sku!: string;

  @Required() @StringField() @Trimmed() @MinLength(1) @MaxLength(120)
  name!: string;

  @Optional() @Nullable() @StringField() @Trimmed() @MaxLength(2000)
  description?: string | null;

  /** exact decimal: text ("49.90") or a JSON number, from 0.00 to 9999999999.99 */
  @Required() @StringField() @DecimalText() @Pattern(/^\d{1,10}(\.\d{1,2})?$/) @Message("must be an amount from 0.00 to 9999999999.99 with at most 2 decimals")
  price!: string;

  /** default true for a new product; an update without it keeps the current value */
  @Optional() @BooleanField()
  active?: boolean;
}
