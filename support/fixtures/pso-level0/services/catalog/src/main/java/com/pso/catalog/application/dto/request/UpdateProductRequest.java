package com.pso.catalog.application.dto.request;

import jakarta.validation.constraints.DecimalMax;
import jakarta.validation.constraints.DecimalMin;
import jakarta.validation.constraints.Digits;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.math.BigDecimal;

/**
 * Body of PUT /products/{id}: a full replacement, every field is given. Validated with Jakarta Validation before
 * the service runs (a violation is a 400 validation_failed problem listing each field); unknown JSON properties are rejected.
 */
public record UpdateProductRequest(
        @NotBlank @Size(min = 3, max = 64) @Pattern(regexp = "^[A-Z0-9][A-Z0-9-]*[A-Z0-9]$", message = "must contain only upper-case letters, digits and inner hyphens (for example KB-100)") String sku,
        @NotBlank @Size(min = 1, max = 120) String name,
        @Size(max = 2000) String description,
        @NotNull @Digits(integer = 10, fraction = 2) @DecimalMin("0.00") @DecimalMax("9999999999.99") BigDecimal price,
        @NotNull Boolean active) {
}
