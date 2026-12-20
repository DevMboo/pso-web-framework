package com.pso.catalog.application.dto.response;

import java.util.List;
import org.springframework.data.domain.Page;

/**
 * The paginated contract of every list endpoint: the items of the requested page and where it is in the whole result. It is a
 * documented, stable shape (the Spring Page type is an internal one and is never returned as is).
 */
public record PageResponse<T>(List<T> items, int page, int size, long totalItems, int totalPages) {

    public static <T> PageResponse<T> of(Page<T> page) {
        return new PageResponse<>(page.getContent(), page.getNumber(), page.getSize(), page.getTotalElements(), page.getTotalPages());
    }
}
