package com.pso.catalog.application.mapper;

import static com.pso.test.PsoAssert.assertMatches;

import java.math.BigDecimal;
import java.util.Map;
import org.junit.jupiter.api.Test;
import com.pso.catalog.application.dto.request.CreateProductRequest;

/** Unit test (PSO Testing: Arrange, Act, Assert): the mapper alone, without a Spring context or a database. */
class ProductMapperTests {

    private final ProductMapper mapper = new ProductMapper();

    @Test
    void aCreateRequestBecomesTheResponseWithTrimmedText() {
        CreateProductRequest request = new CreateProductRequest(" KB-101 ", " Sample name 1 ", " Sample description 1 ", new BigDecimal("11.00"), true);

        var response = mapper.toResponse(mapper.toEntity(request));

        assertMatches(Map.ofEntries(Map.entry("sku", "KB-101"), Map.entry("name", "Sample name 1"), Map.entry("description", "Sample description 1"), Map.entry("price", "11.00"), Map.entry("active", true)), response);
    }
}
