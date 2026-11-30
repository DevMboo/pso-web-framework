package com.pso.test;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;
import org.junit.jupiter.api.Tag;

/** PSO test category: a contract test: schemas, API contracts, Dispatch envelopes, compatibility (pso test --type contract). A test class or method without a PSO category is a unit test. */
@Target({ElementType.TYPE, ElementType.METHOD})
@Retention(RetentionPolicy.RUNTIME)
@Tag("contract")
public @interface ContractTest {
}
