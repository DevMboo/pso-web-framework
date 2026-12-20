package com.pso.spring.http;

import io.micrometer.core.instrument.FunctionCounter;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.binder.MeterBinder;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass;
import org.springframework.context.annotation.Bean;

/**
 * Metrics of the PSO HTTP client's resilience, per declared service (tag {@code service}):
 * <ul>
 *   <li>{@code pso.http.client.retries} (counter): attempts made after the first one;</li>
 *   <li>{@code pso.http.client.circuit.state} (gauge, services with a circuit breaker): 0 closed, 1 half-open, 2 open;</li>
 *   <li>{@code pso.http.client.circuit.opens} (counter): how often the circuit opened.</li>
 * </ul>
 * Exposed wherever Micrometer exports (for example /actuator/prometheus and /actuator/metrics).
 */
@AutoConfiguration(after = PsoHttpClientAutoConfiguration.class)
@ConditionalOnClass(MeterBinder.class)
public class PsoHttpClientMetricsAutoConfiguration {

    @Bean
    @ConditionalOnBean(DefaultPsoHttpClient.class)
    MeterBinder psoHttpClientMetrics(DefaultPsoHttpClient client) {
        return registry -> {
            for (String service : client.retries().keySet()) {
                FunctionCounter.builder("pso.http.client.retries", client, c -> c.retries().getOrDefault(service, 0L))
                    .description("Retried attempts of PSO HTTP client calls").tag("service", service).register(registry);
            }
            for (String service : client.circuits().keySet()) {
                Gauge.builder("pso.http.client.circuit.state", client, c -> c.circuits().get(service).level())
                    .description("Circuit breaker state: 0 closed, 1 half-open, 2 open").tag("service", service).register(registry);
                FunctionCounter.builder("pso.http.client.circuit.opens", client, c -> c.circuits().get(service).opens())
                    .description("Times the circuit breaker opened").tag("service", service).register(registry);
            }
        };
    }
}
