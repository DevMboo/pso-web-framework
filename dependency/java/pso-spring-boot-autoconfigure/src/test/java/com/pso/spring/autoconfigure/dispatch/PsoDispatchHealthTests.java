package com.pso.spring.autoconfigure.dispatch;

import static org.assertj.core.api.Assertions.assertThat;

import com.pso.dispatch.DispatchAdapter;
import com.pso.dispatch.PsoDispatch;
import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.jupiter.api.Test;
import org.springframework.boot.actuate.health.Health;
import org.springframework.boot.actuate.health.HealthIndicator;
import org.springframework.boot.actuate.health.Status;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;

/** The Actuator component {@code dispatch} that {@code pso dispatch:health} reads: the adapter's own health, never a guess. */
class PsoDispatchHealthTests {

    private static PsoDispatch dispatch(AtomicBoolean up) {
        return new PsoDispatch() {
            @Override public DispatchAdapter.PublishResult publish(String type, Object payload, PublishInput in) { throw new UnsupportedOperationException(); }
            @Override public DispatchAdapter.Health health() { return new DispatchAdapter.Health(up.get(), up.get() ? "connected" : "connection refused"); }
            @Override public Metrics metrics() { return new Metrics(7, 0, 5, 1, 3, 1, 0, 0, 0, 5, 500, 200); }
        };
    }

    private final ApplicationContextRunner runner = new ApplicationContextRunner()
        .withConfiguration(AutoConfigurations.of(PsoDispatchHealthAutoConfiguration.class));

    @Test
    void theComponentFollowsTheBrokerAndCarriesTheCounters() {
        AtomicBoolean up = new AtomicBoolean(true);
        runner.withBean(PsoDispatch.class, () -> dispatch(up)).run(ctx -> {
            HealthIndicator indicator = ctx.getBean("dispatchHealthIndicator", HealthIndicator.class);
            Health h = indicator.health();
            assertThat(h.getStatus()).isEqualTo(Status.UP);
            assertThat(h.getDetails()).containsEntry("broker", "connected").containsEntry("published", 7L).containsEntry("deadLettered", 1L);
            up.set(false);
            assertThat(indicator.health().getStatus()).as("an unreachable broker is DOWN, not UP with a note").isEqualTo(Status.DOWN);
        });
    }

    @Test
    void disabledDispatchIsUnknownAndNeverTakesTheServiceDown() {
        runner.withBean(PsoDispatch.class, PsoDispatch.Disabled::new).run(ctx -> {
            Health h = ctx.getBean("dispatchHealthIndicator", HealthIndicator.class).health();
            assertThat(h.getStatus()).as("a service without dispatch must stay healthy").isEqualTo(Status.UNKNOWN);
            assertThat(h.getDetails()).containsEntry("state", "disabled");
        });
    }

    @Test
    void noDispatchNoComponentAndItCanBeSwitchedOff() {
        runner.run(ctx -> assertThat(ctx).doesNotHaveBean("dispatchHealthIndicator"));
        runner.withBean(PsoDispatch.class, () -> dispatch(new AtomicBoolean(true))).withPropertyValues("management.health.dispatch.enabled=false")
            .run(ctx -> assertThat(ctx).doesNotHaveBean("dispatchHealthIndicator"));
    }
}
