package com.pso.spring.autoconfigure.dispatch;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import org.junit.jupiter.api.Test;
import org.springframework.boot.actuate.endpoint.InvalidEndpointRequestException;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;

/** The psooutbox actuator endpoint is never there unless its access is granted AND it is exposed; its replay refuses a request without a scope. */
class PsoOutboxEndpointTests {

    private final ApplicationContextRunner runner = new ApplicationContextRunner()
        // what SpringApplication does: relaxed enum values such as "unrestricted"
        .withInitializer(ctx -> ctx.getEnvironment().setConversionService(new org.springframework.boot.convert.ApplicationConversionService()))
        .withUserConfiguration(PsoDispatchAutoConfiguration.OutboxEndpoint.class)
        .withConfiguration(AutoConfigurations.of(org.springframework.boot.actuate.autoconfigure.endpoint.EndpointAutoConfiguration.class))
        .withBean(Outbox.class, Outbox::disabled)
        .withPropertyValues("pso.dispatch.enabled=true", "pso.dispatch.outbox.enabled=true");

    @Test
    void theEndpointIsOffByDefaultEvenWhenExposed() {
        runner.run(ctx -> assertThat(ctx).doesNotHaveBean(PsoOutboxEndpoint.class));
        runner.withPropertyValues("management.endpoints.web.exposure.include=*").run(ctx -> assertThat(ctx).doesNotHaveBean(PsoOutboxEndpoint.class));
    }

    @Test
    void theEndpointExistsOnlyWithExplicitAccessAndExposure() {
        runner.withPropertyValues("management.endpoint.psooutbox.access=unrestricted", "management.endpoints.web.exposure.include=psooutbox")
            .run(ctx -> assertThat(ctx).hasSingleBean(PsoOutboxEndpoint.class));
        runner.withPropertyValues("pso.dispatch.outbox.enabled=false", "management.endpoint.psooutbox.access=unrestricted", "management.endpoints.web.exposure.include=psooutbox")
            .run(ctx -> assertThat(ctx).as("no outbox, no endpoint").doesNotHaveBean(PsoOutboxEndpoint.class));
    }

    @Test
    void aReplayNeedsEitherIdsOrAll() {
        PsoOutboxEndpoint endpoint = new PsoOutboxEndpoint(Outbox.disabled());
        assertThatThrownBy(() -> endpoint.replay(null, null)).isInstanceOf(InvalidEndpointRequestException.class);
        assertThatThrownBy(() -> endpoint.replay(" , ", false)).isInstanceOf(InvalidEndpointRequestException.class);
        assertThatThrownBy(() -> endpoint.replay("a", true)).isInstanceOf(InvalidEndpointRequestException.class);
        assertThatThrownBy(() -> endpoint.replay(null, true)).as("the disabled placeholder refuses, it does not pretend")
            .isInstanceOf(com.pso.dispatch.DispatchException.class).hasMessageContaining("dispatch is disabled");
    }
}
