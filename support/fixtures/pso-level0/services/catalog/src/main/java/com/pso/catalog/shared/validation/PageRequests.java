package com.pso.catalog.shared.validation;

import com.pso.catalog.shared.exception.InvalidRequestException;
import java.util.Set;
import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Pageable;
import org.springframework.data.domain.Sort;

/**
 * Builds a database-level page request from the query parameters of a list endpoint. The sort field must be one of the fields the
 * endpoint allows (sorting by anything else is refused, never passed to the database), the page size has a maximum, and the order
 * is always total: ties are broken by id so a page never repeats or skips a row.
 */
public final class PageRequests {

    private PageRequests() {
    }

    /**
     * @param sort "field" or "field,asc" or "field,desc"; null means the default
     */
    public static Pageable of(int page, int size, String sort, Set<String> allowedSort, String defaultSort, int maxSize) {
        if (page < 0) {
            throw new InvalidRequestException("page must be 0 or greater");
        }
        if (size < 1 || size > maxSize) {
            throw new InvalidRequestException("size must be between 1 and " + maxSize);
        }
        String value = sort == null || sort.isBlank() ? defaultSort : sort.strip();
        String[] parts = value.split(",", -1);
        String field = parts[0].strip();
        if (!allowedSort.contains(field)) {
            throw new InvalidRequestException("sort must be one of " + String.join(", ", allowedSort.stream().sorted().toList()));
        }
        Sort.Direction direction = Sort.Direction.ASC;
        if (parts.length == 2) {
            direction = switch (parts[1].strip().toLowerCase()) {
                case "asc" -> Sort.Direction.ASC;
                case "desc" -> Sort.Direction.DESC;
                default -> throw new InvalidRequestException("the sort direction must be asc or desc");
            };
        } else if (parts.length > 2) {
            throw new InvalidRequestException("sort is field or field,asc or field,desc");
        }
        return PageRequest.of(page, size, Sort.by(direction, field).and(Sort.by(Sort.Direction.ASC, "id")));
    }
}
