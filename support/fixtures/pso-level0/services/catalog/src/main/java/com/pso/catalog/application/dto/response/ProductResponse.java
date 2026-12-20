package com.pso.catalog.application.dto.response;

import com.fasterxml.jackson.annotation.JsonFormat;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.UUID;

/**
 * A product as the API returns it. Decimal amounts are JSON strings ("12.50"): their exact value survives every client. Internal columns (version) never leave the service.
 */
public record ProductResponse(
        UUID id,
        String sku,
        String name,
        String description,
        @JsonFormat(shape = JsonFormat.Shape.STRING) BigDecimal price,
        Boolean active,
        Instant createdAt,
        Instant updatedAt) {
}
