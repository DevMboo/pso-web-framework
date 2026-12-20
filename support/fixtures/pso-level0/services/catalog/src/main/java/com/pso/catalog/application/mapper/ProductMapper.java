package com.pso.catalog.application.mapper;

import com.pso.catalog.application.dto.request.CreateProductRequest;
import com.pso.catalog.application.dto.request.UpdateProductRequest;
import com.pso.catalog.application.dto.response.ProductResponse;
import com.pso.catalog.infrastructure.entity.ProductEntity;
import org.springframework.stereotype.Component;

/** Converts between the API records and the entity; text is trimmed here, once. */
@Component
public class ProductMapper {

    public ProductEntity toEntity(CreateProductRequest request) {
        ProductEntity entity = ProductEntity.create();
        entity.setSku(request.sku().strip());
        entity.setName(request.name().strip());
        entity.setDescription(request.description() == null ? null : request.description().strip());
        entity.setPrice(request.price());
        if (request.active() != null) {
            entity.setActive(request.active());
        }
        return entity;
    }

    public void update(ProductEntity entity, UpdateProductRequest request) {
        entity.setSku(request.sku().strip());
        entity.setName(request.name().strip());
        entity.setDescription(request.description() == null ? null : request.description().strip());
        entity.setPrice(request.price());
        if (request.active() != null) {
            entity.setActive(request.active());
        }
    }

    public ProductResponse toResponse(ProductEntity entity) {
        return new ProductResponse(entity.getId(), entity.getSku(), entity.getName(), entity.getDescription(), entity.getPrice(), entity.isActive(), entity.getCreatedAt(), entity.getUpdatedAt());
    }
}
