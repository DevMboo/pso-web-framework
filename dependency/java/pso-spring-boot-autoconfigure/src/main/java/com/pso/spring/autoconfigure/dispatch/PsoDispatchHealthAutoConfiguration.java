package com.pso.spring.autoconfigure.dispatch;

import com.pso.dispatch.DispatchAdapter;
import com.pso.dispatch.PsoDispatch;
import org.springframework.boot.actuate.autoconfigure.health.ConditionalOnEnabledHealthIndicator;
import org.springframework.boot.actuate.health.AbstractHealthIndicator;
import org.springframework.boot.actuate.health.Health;
import org.springframework.boot.actuate.health.HealthIndicator;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.context.annotation.Bean;

/**
 * The broker health of Dispatch as the Actuator health component {@code dispatch} ({@code GET /actuator/health/dispatch}), the
 * same signal the orchestrator and the native runtimes report in their readiness: a service whose broker is unreachable cannot do
 * its work, so it is not ready. {@code pso dispatch:health} reads it. The health of the adapter itself is the answer: nothing is
 * inferred from configuration. Details (provider detail, counters) follow {@code management.endpoint.health.show-details}, which
 * the generated services keep at {@code never}; turn the component off with {@code management.health.dispatch.enabled=false}.
 */
@AutoConfiguration(after = PsoDispatchAutoConfiguration.class)
@ConditionalOnClass({PsoDispatch.class, AbstractHealthIndicator.class})
@ConditionalOnBean(PsoDispatch.class)
@ConditionalOnEnabledHealthIndicator("dispatch")
public class PsoDispatchHealthAutoConfiguration {

    @Bean
    @ConditionalOnMissingBean(name = "dispatchHealthIndicator")
    HealthIndicator dispatchHealthIndicator(PsoDispatch dispatch) {
        return new AbstractHealthIndicator("Dispatch health check failed") {
            @Override
            protected void doHealthCheck(Health.Builder builder) {
                // dispatch switched off is not a broker failure: UNKNOWN leaves the aggregate health (and readiness) untouched
                if (dispatch instanceof PsoDispatch.Disabled) {
                    builder.unknown().withDetail("state", "disabled");
                    return;
                }
                DispatchAdapter.Health h = dispatch.health();
                (h.up() ? builder.up() : builder.down()).withDetail("broker", h.detail());
                PsoDispatch.Metrics m = dispatch.metrics();
                if (m != null) {
                    builder.withDetail("published", m.published()).withDetail("consumed", m.consumed()).withDetail("failed", m.failed())
                        .withDetail("retried", m.retried()).withDetail("deadLettered", m.deadLettered());
                }
            }
        };
    }
}
