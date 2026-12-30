package com.pso.it.dispatch;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.pso.dispatch.DispatchAdapter;
import com.pso.dispatch.DispatchRuntime;
import com.pso.dispatch.Envelope;
import com.pso.dispatch.Events;
import com.pso.dispatch.PsoDispatch;
import com.pso.dispatch.kafka.KafkaAdapter;
import com.pso.dispatch.rabbitmq.RabbitMqAdapter;
import com.pso.dispatch.redis.RedisStreamsAdapter;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.MethodSource;
import org.springframework.context.ConfigurableApplicationContext;

/**
 * Broker-side delayed redelivery ({@code pso.dispatch.retry.mode=delayed}) against the REAL brokers of support/scripts/dispatch-brokers.mjs
 * (PSO_TEST_REDIS_URL, PSO_TEST_RABBITMQ_URL, PSO_TEST_KAFKA_BROKERS; skipped without them): a failure is redelivered by the broker after
 * the delay while other messages keep flowing, attempts 1, 2, 3 reach the handler, the last one is dead-lettered with x-pso-attempts 3, and
 * a retry scheduled before a consumer stops reaches the consumer started later. Inline mode is covered, unchanged, by DispatchTests.
 */
class DelayedRetryTests {

    static final ObjectMapper M = new ObjectMapper();
    static final long DELAY = 1000;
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

    static DispatchAdapter adapter(String provider) {
        DispatchTests.requireBroker(provider);
        return switch (provider) {
            case "redis" -> new RedisStreamsAdapter(new RedisStreamsAdapter.Config(DispatchTests.env("PSO_TEST_REDIS_URL"), 10_000, Duration.ofSeconds(60), Duration.ofMillis(200), true));
            case "rabbitmq" -> new RabbitMqAdapter(new RabbitMqAdapter.Config(DispatchTests.env("PSO_TEST_RABBITMQ_URL"), "pso."));
            default -> new KafkaAdapter(new KafkaAdapter.Config(List.of(DispatchTests.env("PSO_TEST_KAFKA_BROKERS")), "dr-" + UUID.randomUUID().toString().substring(0, 6), true, 1, 1, false, null, null, null));
        };
    }

    /** what the handler saw: event number, attempt, time */
    record Seen(int n, int attempt, long at) {
    }

    DispatchRuntime runtime(String provider, String channel, String group, List<Seen> seen, int succeedFromAttempt) {
        Events.Registry reg = new Events.Registry();
        reg.add(new Events.Decl("dr.event", 1, channel, null, "full", null, true, null));
        DispatchRuntime rt = new DispatchRuntime(new DispatchRuntime.Settings("dr-service", 4, 10, true, 3, 1000, 30_000, 2.0, true, Envelope.MAX_BYTES, 60_000, 5_000,
            "delayed", List.of(DELAY)), adapter(provider), reg, null, M);
        rt.register("dr.event", group, 4, (p, c) -> {
            seen.add(new Seen(p.get("n").asInt(), c.attempt(), System.currentTimeMillis()));
            if (c.attempt() < succeedFromAttempt) {
                throw new IllegalStateException("boom");
            }
        });
        rt.start();
        cleanup.add(rt::stop);
        return rt;
    }

    static void until(java.util.function.BooleanSupplier c, long ms) throws Exception {
        DispatchTests.until(c, ms);
    }

    static Seen first(List<Seen> seen, int n, int attempt) {
        return seen.stream().filter(s -> s.n() == n && s.attempt() == attempt).findFirst().orElse(null);
    }

    @ParameterizedTest(name = "[{0}] redelivered by the broker after the delay, others flow meanwhile, attempts 1,2,3, then the DLQ with x-pso-attempts 3")
    @MethodSource("providers")
    void delayedRedeliveryThenDeadLetter(String provider) throws Exception {
        String run = UUID.randomUUID().toString().substring(0, 8);
        String channel = "dr-" + run, group = "billing-" + run;
        DispatchAdapter watcher = adapter(provider);
        watcher.connect();
        cleanup.add(watcher::close);
        List<DispatchAdapter.Delivery> dead = new CopyOnWriteArrayList<>();
        DispatchAdapter.SubscriptionHandle wh = watcher.subscribe(new DispatchAdapter.Subscription(channel + ".dlq", "watch-" + run, 1, 5, d -> {
            dead.add(d);
            d.ack();
        }));
        cleanup.add(0, () -> wh.stop(2000));
        List<Seen> seen = new CopyOnWriteArrayList<>();
        DispatchRuntime rt = runtime(provider, channel, group, seen, 99); // always fails: n=1
        if (provider.equals("kafka")) {
            rt.publish("dr.event", Map.of("n", 0)); // n=0 fails too; wait until the consumer group is live before measuring
            until(() -> first(seen, 0, 1) != null, 60_000);
        }
        rt.publish("dr.event", Map.of("n", 1));
        until(() -> first(seen, 1, 1) != null, 60_000);
        rt.publish("dr.event", Map.of("n", 2)); // published after attempt 1 failed: handled before the retry, never blocked by it
        until(() -> first(seen, 1, 3) != null, 60_000);
        Seen a1 = first(seen, 1, 1), a2 = first(seen, 1, 2), a3 = first(seen, 1, 3), other = first(seen, 2, 1);
        assertThat(seen.stream().filter(s -> s.n() == 1).map(Seen::attempt).toList()).as("attempts of the failing message").containsExactly(1, 2, 3);
        assertThat(other).as("the other message was handled").isNotNull();
        assertThat(other.at()).as("the other message did not wait for the retry").isLessThan(a2.at());
        assertThat(a2.at() - a1.at()).as("redelivered after ~the delay").isGreaterThanOrEqualTo(DELAY - 100).isLessThan(30_000);
        assertThat(a3.at() - a2.at()).isGreaterThanOrEqualTo(DELAY - 100).isLessThan(30_000);
        until(() -> dead.stream().anyMatch(d -> new String(d.body()).contains("\"n\":1")), 60_000);
        DispatchAdapter.Delivery d = dead.stream().filter(x -> new String(x.body()).contains("\"n\":1")).findFirst().orElseThrow();
        assertThat(d.headers()).containsEntry("x-pso-attempts", "3").containsEntry("x-pso-reason", "handler-failed:IllegalStateException").containsEntry("x-pso-group", group)
            .containsEntry("x-pso-original-channel", channel);
        assertThat(Envelope.parse(d.body()).payload().get("n").asInt()).as("the original body").isEqualTo(1);
        Thread.sleep(DELAY + 500);
        assertThat(seen.stream().filter(s -> s.n() == 1).count()).as("nothing after the dead letter").isEqualTo(3);
        until(() -> rt.metrics().deadLettered() >= 1, 10_000);
        assertThat(rt.metrics().retried()).isGreaterThanOrEqualTo(2);
    }

    @ParameterizedTest(name = "[{0}] a retry scheduled before the consumer stopped reaches the consumer started later")
    @MethodSource("providers")
    void scheduledRetrySurvivesAConsumerRestart(String provider) throws Exception {
        String run = UUID.randomUUID().toString().substring(0, 8);
        String channel = "dr-" + run, group = "billing-" + run;
        List<Seen> before = new CopyOnWriteArrayList<>();
        DispatchRuntime rt1 = runtime(provider, channel, group, before, 2); // attempt 1 fails, attempt 2 succeeds
        rt1.publish("dr.event", Map.of("n", 7));
        until(() -> first(before, 7, 1) != null, 60_000);
        Thread.sleep(300); // the retry is scheduled and the original acknowledged
        rt1.stop();
        assertThat(before).extracting(Seen::attempt).containsExactly(1);
        Thread.sleep(DELAY + 500); // the retry becomes due while no consumer runs
        List<Seen> after = new CopyOnWriteArrayList<>();
        runtime(provider, channel, group, after, 2);
        until(() -> first(after, 7, 2) != null, 60_000);
        Thread.sleep(500);
        assertThat(after.stream().filter(s -> s.n() == 7).map(Seen::attempt).toList()).as("the new consumer runs the scheduled attempt").containsExactly(2);
    }

    // ------------------------------------------------------------------ Spring configuration

    @ParameterizedTest(name = "[{0}] pso.dispatch.retry.mode=delayed in a Spring application: fail-twice succeeds on attempt 3 through the broker")
    @MethodSource("providers")
    void springDelayedMode(String provider) throws Exception {
        DispatchTests.requireBroker(provider);
        String run = UUID.randomUUID().toString();
        try (ConfigurableApplicationContext ctx = DispatchTests.run(provider, DispatchTests.service(), "pso.dispatch.retry.mode=delayed", "pso.dispatch.retry.delays=200ms,300ms")) {
            PsoDispatch d = ctx.getBean(PsoDispatch.class);
            d.publish("it.user-created", DispatchTests.event(run, 1, "fail-twice"));
            DispatchApp.Handlers h = ctx.getBean(DispatchApp.Handlers.class);
            until(() -> h.seen.contains(run + ":1:attempt3"), 60_000);
            assertThat(d.metrics().retried()).isGreaterThanOrEqualTo(2);
            assertThat(ctx.getBean(DispatchRuntime.class).settings().retryTiers()).containsExactly(200L, 300L);
        }
    }

    /** A Redis that comes back without its data has no groups any more (NOGROUP at every read): deleting the streams does the same to one consumer. */
    @Test
    void redisLostTheConsumerGroup() throws Exception {
        DispatchTests.requireBroker("redis");
        String channel = "lost-" + UUID.randomUUID().toString().substring(0, 8);
        List<Seen> seen = new CopyOnWriteArrayList<>();
        DispatchRuntime rt = runtime("redis", channel, "g", seen, 2); // every event fails once and comes back through the retry stream
        cleanup.add(() -> rt.stop());
        rt.start();
        io.lettuce.core.RedisClient client = io.lettuce.core.RedisClient.create(DispatchTests.env("PSO_TEST_REDIS_URL"));
        cleanup.add(client::shutdown);
        for (int n = 1; n <= 3; n++) {
            if (n > 1) {
                client.connect().sync().del(channel, com.pso.dispatch.DelayedRetry.redisRetryStream(channel, "g"));
            }
            rt.publish("dr.event", Map.of("n", n));
            int event = n;
            until(() -> seen.stream().anyMatch(s -> s.n() == event && s.attempt() == 2), 20_000);
        }
        assertThat(seen).hasSize(6);
    }

    @Test
    void springRefusesAnInvalidRetryConfiguration() {
        String[] base = {"pso.dispatch.enabled=true", "pso.dispatch.provider=redis", "pso.dispatch.redis.url=redis://127.0.0.1:1"};
        assertThat(DispatchTests.failure(with(base, "pso.dispatch.retry.mode=later"))).contains("PSO_DISPATCH_RETRY").contains("pso.dispatch.retry.mode");
        assertThat(DispatchTests.failure(with(base, "pso.dispatch.retry.mode=delayed", "pso.dispatch.retry.delays=50ms"))).contains("PSO_DISPATCH_RETRY").contains("pso.dispatch.retry.delays");
        assertThat(DispatchTests.failure(with(base, "pso.dispatch.retry.mode=delayed", "pso.dispatch.retry.delays=169h"))).contains("PSO_DISPATCH_RETRY");
        assertThat(DispatchTests.failure(with(base, "pso.dispatch.retry.mode=delayed", "pso.dispatch.retry.max-attempts=12",
            "pso.dispatch.retry.delays=1s,2s,3s,4s,5s,6s,7s,8s,9s,10s,11s"))).contains("PSO_DISPATCH_RETRY").contains("at most 10");
        assertThat(DispatchTests.failure(with(base, "pso.dispatch.retry.mode=delayed", "pso.dispatch.retry.delays=5 seconds"))).contains("delays");
    }

    static String[] with(String[] base, String... extra) {
        List<String> all = new ArrayList<>(List.of(base));
        all.addAll(List.of(extra));
        return all.toArray(new String[0]);
    }
}
