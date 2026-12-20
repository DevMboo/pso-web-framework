package com.pso.catalog.infrastructure.persistence;

import com.pso.catalog.infrastructure.entity.ProductEntity;
import org.springframework.data.jpa.domain.Specification;

/**
 * The filters of the list endpoint, evaluated by the database (WHERE clauses), never in memory. Text filters are case-insensitive
 * "contains" matches with the LIKE wildcards of the input escaped; unique and boolean fields match exactly.
 */
public final class ProductSpecifications {

    private ProductSpecifications() {
    }

    public static Specification<ProductEntity> matching(String sku, String name, Boolean active) {
        Specification<ProductEntity> spec = (root, query, cb) -> cb.conjunction();
        if (sku != null && !sku.isBlank()) {
            spec = spec.and((root, query, cb) -> cb.equal(root.get("sku"), sku.strip()));
        }
        if (name != null && !name.isBlank()) {
            String like = "%" + name.strip().toLowerCase().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%";
            spec = spec.and((root, query, cb) -> cb.like(cb.lower(root.get("name")), like, '\\'));
        }
        if (active != null) {
            spec = spec.and((root, query, cb) -> cb.equal(root.get("active"), active));
        }
        return spec;
    }
}
