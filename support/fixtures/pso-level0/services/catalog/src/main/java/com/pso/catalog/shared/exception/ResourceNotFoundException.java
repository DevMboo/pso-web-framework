package com.pso.catalog.shared.exception;

import com.pso.spring.autoconfigure.problem.PsoProblemException;
import org.springframework.http.HttpStatus;

/**
 * A requested resource does not exist: 404 with the "not_found" problem (RFC 9457). The detail names the resource and its id,
 * never anything the caller did not send.
 */
public class ResourceNotFoundException extends PsoProblemException {

    public ResourceNotFoundException(String resource, Object id) {
        super(HttpStatus.NOT_FOUND, "not_found", resource + " " + id + " does not exist");
    }
}
