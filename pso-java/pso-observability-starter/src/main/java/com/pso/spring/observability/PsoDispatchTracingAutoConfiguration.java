package com.pso.spring.observability;

import com.pso.dispatch.DispatchTracing;
import io.micrometer.tracing.Tracer;
import io.micrometer.tracing.propagation.Propagator;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.context.annotation.Bean;

/**
 * W3C Trace Context through PSO Dispatch (publish, consume, transactional outbox), on the tracer Spring Boot configured. The dispatch
 * runtime picks this bean up when it exists; without this starter envelopes carry no trace, exactly as before.
 */
@AutoConfiguration(afterName = {
    "org.springframework.boot.actuate.autoconfigure.tracing.MicrometerTracingAutoConfiguration",
    "org.springframework.boot.actuate.autoconfigure.tracing.OpenTelemetryTracingAutoConfiguration"},
    beforeName = "com.pso.spring.autoconfigure.dispatch.PsoDispatchAutoConfiguration")
@ConditionalOnClass({Tracer.class, Propagator.class, DispatchTracing.class})
public class PsoDispatchTracingAutoConfiguration {

    @Bean
    @ConditionalOnMissingBean(DispatchTracing.class)
    @ConditionalOnBean({Tracer.class, Propagator.class})
    DispatchTracing psoDispatchTracing(Tracer tracer, Propagator propagator) {
        return new MicrometerDispatchTracing(tracer, propagator);
    }
}
