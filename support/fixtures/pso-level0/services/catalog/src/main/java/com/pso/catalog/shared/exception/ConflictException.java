package com.pso.catalog.shared.exception;

import com.pso.spring.autoconfigure.problem.PsoProblemException;
import org.springframework.http.HttpStatus;

/** The request conflicts with the current state of a resource (a duplicate unique value, a concurrent change): 409 "conflict". */
public class ConflictException extends PsoProblemException {

    public ConflictException(String detail) {
        super(HttpStatus.CONFLICT, "conflict", detail);
    }
}
