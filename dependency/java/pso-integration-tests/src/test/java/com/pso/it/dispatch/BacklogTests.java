package com.pso.it.dispatch;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.pso.dispatch.BacklogProbe;
import com.pso.dispatch.BacklogSampler;
import com.pso.dispatch.DispatchRuntime;
import com.pso.dispatch.Envelope;
import com.pso.dispatch.Events;
import com.pso.spring.autoconfigure.dispatch.PsoDispatchBacklog;
import com.pso.spring.autoconfigure.dispatch.PsoDispatchMetrics;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.MethodSource;
import org.springframework.context.ConfigurableApplicationContext;

/**
 * Consumer lag and dead-letter depth read from the REAL brokers of support/scripts/dispatch-brokers.mjs (PSO_TEST_REDIS_URL,
 * PSO_TEST_RABBITMQ_URL, PSO_TEST_KAFKA_BROKERS; skipped without them): a caught-up group has lag 0; with the consumer stopped, 5 published
 * messages are lag 5; a consumer of the same group started again brings it back to 0; a message whose handler always fails makes the
 * dead-letter depth 1. Through the probe, the sampler and the Micrometer gauges.
 */
class BacklogTests {

    static final ObjectMapper M = new ObjectMapper();
    private final List<Runnable> cleanup = new ArrayList<>();

    @AfterEach
    void close() {
        for (Runnable r : cleanup) {
            try {
                r.run();
            } catch (RuntimeException ignored) {
                // already stopped
            }
        }
    }

    static List<String> providers() {
        return List.of("redis", "rabbitmq", "kafka");
    }

    DispatchRuntime runtime(String provider, String channel, String group, List<Integer> seen) {
        Events.Registry reg = new Events.Registry();
        reg.add(new Events.Decl("bl.event", 1, channel, null, "full", null, true, null));
        // inline retry: 2 attempts 20 ms apart, then the dead-letter channel
        DispatchRuntime rt = new DispatchRuntime(new DispatchRuntime.Settings("bl-service", 4, 10, true, 2, 20, 50, 2.0, true, Envelope.MAX_BYTES, 60_000, 5_000),
            DelayedRetryTests.adapter(provider), reg, null, M);
        if (seen != null) {
            rt.register("bl.event", group, 4, (p, c) -> {
                if (p.path("poison").asBoolean()) {
                    throw new IllegalStateException("poison");
                }
                seen.add(p.get("n").asInt());
            });
        }
        rt.start();
        cleanup.add(0, rt::stop);
        return rt;
    }

    static double gauge(MeterRegistry r, String name, String... tags) {
        Gauge g = r.find(name).tags(tags).gauge();
        return g == null ? Double.NaN : g.value();
    }

    @ParameterizedTest(name = "[{0}] lag 0 -> consumer stopped, 5 published -> lag 5 -> consumer restarted -> 0; poison -> dead-letter depth 1")
    @MethodSource("providers")
    void lagAndDeadLetterDepthFromTheBroker(String provider) throws Exception {
        String run = UUID.randomUUID().toString().substring(0, 8);
        String channel = "bl-" + run, group = "billing-" + run;
        List<Integer> seen = new CopyOnWriteArrayList<>();

        // 1. a caught-up group: lag 0 (through the Spring gauges: PsoDispatchBacklog + PsoDispatchMetrics, 1 s interval)
        DispatchRuntime a = runtime(provider, channel, group, seen);
        assertThat(a.consumerGroups()).containsExactly(new BacklogSampler.Target(channel, group));
        a.publish("bl.event", Map.of("n", 0));
        DispatchTests.until(() -> seen.contains(0), 60_000);
        SimpleMeterRegistry ra = new SimpleMeterRegistry();
        PsoDispatchBacklog ba = new PsoDispatchBacklog(a, BacklogSampler.Settings.of(Duration.ofSeconds(1), null), true);
        new PsoDispatchMetrics(a, null, ba).bindTo(ra);
        ba.start();
        cleanup.add(0, ba::stop);
        DispatchTests.until(() -> gauge(ra, "pso.dispatch.consumer_lag", "channel", channel, "group", group) == 0, 30_000);
        assertThat(gauge(ra, "pso.dispatch.dead_letter_depth", "channel", channel + ".dlq")).as("nothing dead-lettered yet").isEqualTo(0);
        if (provider.equals("redis")) {
            assertThat(gauge(ra, "pso.dispatch.consumer_pending", "channel", channel, "group", group)).isEqualTo(0);
        } else {
            assertThat(ra.find("pso.dispatch.consumer_pending").meter()).as("no pending notion on " + provider + ": no series, not a 0").isNull();
        }
        ba.stop();

        // 2. the consumer stops; 5 messages are published: lag 5, asked of the broker by another process (a publisher-only runtime)
        a.stop();
        DispatchRuntime publisher = runtime(provider, channel, group, null);
        for (int n = 1; n <= 5; n++) {
            publisher.publish("bl.event", Map.of("n", n));
        }
        BacklogSampler sampler = new BacklogSampler((BacklogProbe) publisher.adapter(), provider, List.of(new BacklogSampler.Target(channel, group)),
            new BacklogSampler.Settings(Duration.ofSeconds(5), Duration.ofSeconds(5)), true);
        cleanup.add(0, sampler::stop);
        AtomicReference<BacklogSampler.Snapshot> last = new AtomicReference<>();
        DispatchTests.until(() -> {
            BacklogSampler.Snapshot s = sampler.sampleNow();
            last.set(s);
            return s != null && Long.valueOf(5).equals(s.consumers().get(0).lag());
        }, 30_000);
        assertThat(last.get().consumers().get(0).error()).isNull();
        assertThat(last.get().deadLetters().get(0).depth()).isEqualTo(0);
        assertThat(seen).containsExactly(0);

        // 3. a consumer of the same group starts again: it catches up, lag back to 0
        DispatchRuntime b = runtime(provider, channel, group, seen);
        SimpleMeterRegistry rb = new SimpleMeterRegistry();
        PsoDispatchBacklog bb = new PsoDispatchBacklog(b, BacklogSampler.Settings.of(Duration.ofSeconds(1), null), true);
        new PsoDispatchMetrics(b, null, bb).bindTo(rb);
        bb.start();
        cleanup.add(0, bb::stop);
        DispatchTests.until(() -> seen.containsAll(List.of(1, 2, 3, 4, 5)), 60_000);
        DispatchTests.until(() -> gauge(rb, "pso.dispatch.consumer_lag", "channel", channel, "group", group) == 0, 30_000);

        // 4. a message whose handler always fails: retried, then dead-lettered: depth 1
        b.publish("bl.event", Map.of("n", 6, "poison", true));
        DispatchTests.until(() -> b.metrics().deadLettered() >= 1, 60_000);
        DispatchTests.until(() -> gauge(rb, "pso.dispatch.dead_letter_depth", "channel", channel + ".dlq") == 1, 30_000);
        BacklogSampler.Snapshot s = bb.snapshot();
        assertThat(s.provider()).isEqualTo(provider);
        assertThat(s.deadLetters()).singleElement().satisfies(d -> {
            assertThat(d.deadLetterChannel()).isEqualTo(channel + ".dlq");
            assertThat(d.error()).isNull();
        });
    }

    @ParameterizedTest(name = "[{0}] in a Spring application: the gauges are registered by the dispatch auto-configuration")
    @MethodSource("providers")
    void springBindsTheGauges(String provider) throws Exception {
        DispatchTests.requireBroker(provider);
        String service = DispatchTests.service();
        try (ConfigurableApplicationContext ctx = DispatchTests.run(provider, service, "pso.dispatch.observability.backlog-interval=1s")) {
            MeterRegistry r = ctx.getBean(MeterRegistry.class);
            PsoDispatchBacklog backlog = ctx.getBean(PsoDispatchBacklog.class);
            assertThat(backlog.enabled()).isTrue();
            assertThat(backlog.settings().timeout()).isEqualTo(Duration.ofSeconds(1));
            DispatchTests.until(() -> r.find("pso.dispatch.consumer_lag").tags("channel", "it-events", "group", service).gauge() != null, 30_000);
            DispatchTests.until(() -> r.find("pso.dispatch.dead_letter_depth").tags("channel", "it-events.dlq").gauge() != null, 30_000);
        }
        try (ConfigurableApplicationContext ctx = DispatchTests.run(provider, DispatchTests.service(), "pso.dispatch.observability.backlog-interval=0s")) {
            assertThat(ctx.getBean(PsoDispatchBacklog.class).enabled()).as("interval 0 = off").isFalse();
            Thread.sleep(1500);
            assertThat(ctx.getBean(MeterRegistry.class).find("pso.dispatch.consumer_lag").meter()).isNull();
        }
        assertThat(DispatchTests.failure("pso.dispatch.enabled=true", "pso.dispatch.provider=redis", "pso.dispatch.redis.url=redis://127.0.0.1:1",
            "pso.dispatch.observability.backlog-interval=500ms")).contains("PSO_DISPATCH_BACKLOG").contains("pso.dispatch.observability.backlog-interval");
    }
}
