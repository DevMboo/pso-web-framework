import { BooleanField, Dto, MaxLength, Message, MinLength, Optional, Pattern, Required, StringField } from "@pso/http";

/**
 * Body of PUT /products/:id: a full replacement, every field is given. Validated by PSO before the controller runs: a
 * violation is a 400 validation_failed problem listing each field, unknown properties are rejected. The microservice validates
 * again (it never trusts its callers), so both layers agree on these rules.
 */
@Dto()
export class UpdateProductDto {
  @Required() @StringField() @MinLength(3) @MaxLength(64) @Pattern(/^[A-Z0-9][A-Z0-9-]*[A-Z0-9]$/) @Message("must contain only upper-case letters, digits and inner hyphens (for example KB-100)")
  sku!: string;

  @Required() @StringField() @MinLength(1) @MaxLength(120)
  name!: string;

  @Optional() @StringField() @MaxLength(2000)
  description?: string;

  @Required() @StringField() @Pattern(/^\d{1,10}(\.\d{1,2})?$/) @Message("must be a decimal number with at most 10 integer and 2 fraction digits, as a string (for example \"12.50\")")
  price!: string;

  @Required() @BooleanField()
  active!: boolean;
}
