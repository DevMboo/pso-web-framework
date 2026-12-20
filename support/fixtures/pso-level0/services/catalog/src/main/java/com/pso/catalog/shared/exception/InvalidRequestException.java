package com.pso.catalog.shared.exception;

import com.pso.spring.autoconfigure.problem.PsoProblemException;
import org.springframework.http.HttpStatus;

/** A request parameter is outside what the operation accepts (an unknown sort field, a page that is too large): 400 "bad_request". */
public class InvalidRequestException extends PsoProblemException {

    public InvalidRequestException(String detail) {
        super(HttpStatus.BAD_REQUEST, "bad_request", detail);
    }
}
