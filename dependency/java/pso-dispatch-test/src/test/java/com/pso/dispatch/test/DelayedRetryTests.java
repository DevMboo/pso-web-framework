package com.pso.dispatch.test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.pso.dispatch.ConsumeContext;
import com.pso.dispatch.DelayedRetry;
import com.pso.dispatch.DispatchAdapter;
import com.pso.dispatch.DispatchException;
import com.pso.dispatch.DispatchRuntime;
import com.pso.dispatch.DispatchTracing;
import com.pso.dispatch.Envelope;
import com.pso.dispatch.Events;
import java.io.File;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

/**
 * Broker-side delayed redelivery (retry mode "delayed"): the shared fixture {@code support/fixtures/contracts/dispatch/delayed-retry.json}
 * (names, schedules, attempt headers, retry headers, configuration) and the runtime's decisions against a scripted transport. The
 * brokers themselves are exercised by pso-integration-tests (DelayedRetryTests).
 */
class DelayedRetryTests {

    static final ObjectMapper M = new ObjectMapper();

    static JsonNode fixture() throws Exception {
        return M.readTree(new File("../../../support/fixtures/contracts/dispatch/delayed-retry.json"));
    }

    static List<Long> delays(JsonNode retry) {
        List<String> texts = new ArrayList<>();
        if (retry.has("delays")) {
            retry.get("delays").forEach(d -> texts.add(d.asText()));
        }
        return DelayedRetry.parseDelays(texts);
    }

    static Map<String, String> map(JsonNode n) {
        Map<String, String> m = new LinkedHashMap<>();
        n.fields().forEachRemaining(e -> m.put(e.getKey(), e.getValue().asText()));
        return m;
    }

    @Test
    void topologyNamesMatchTheFixture() throws Exception {
        for (JsonNode c : fixture().get("names")) {
            String ch = c.get("channel").asText(), g = c.get("group").asText(), prefix = c.get("rabbitmqPrefix").asText();
            long ms = c.get("delayMs").asLong();
            assertThat(DelayedRetry.redisDelayedKey(ch, g)).isEqualTo(c.get("redis").get("delayed").asText());
            assertThat(DelayedRetry.redisRetryStream(ch, g)).isEqualTo(c.get("redis").get("stream").asText());
            assertThat(DelayedRetry.rabbitQueue(prefix, ch, g)).isEqualTo(c.get("rabbitmq").get("queue").asText());
            assertThat(DelayedRetry.rabbitRetryQueue(prefix, ch, g, ms)).isEqualTo(c.get("rabbitmq").get("retryQueue").asText());
            assertThat(c.get("rabbitmq").get("deadLetterExchange").asText()).isEmpty();
            assertThat(DelayedRetry.rabbitQueue(prefix, ch, g)).isEqualTo(c.get("rabbitmq").get("deadLetterRoutingKey").asText());
            assertThat(DelayedRetry.kafkaRetryTopic(ch, g, ms)).isEqualTo(c.get("kafka").get("topic").asText());
            assertThat(DelayedRetry.kafkaRetryGroup(g)).isEqualTo(c.get("kafka").get("consumerGroup").asText());
        }
    }

    @Test
    void schedulesAndTiersMatchTheFixture() throws Exception {
        for (JsonNode c : fixture().get("schedules")) {
            JsonNode r = c.get("retry");
            String name = c.get("name").asText();
            boolean enabled = r.get("enabled").asBoolean();
            int max = r.get("maxAttempts").asInt();
            List<Long> d = delays(r);
            DispatchRuntime.Settings s = new DispatchRuntime.Settings("svc-service", 1, 10, enabled, max, r.get("initialDelayMs").asLong(), r.get("maxDelayMs").asLong(),
                r.get("multiplier").asDouble(), true, Envelope.MAX_BYTES, 1000, 1000, "delayed", d);
            List<Long> after = new ArrayList<>();
            if (enabled) {
                for (int n = 1; n < max; n++) {
                    after.add(s.delayFor(n));
                }
            }
            List<Long> expected = new ArrayList<>();
            c.get("delaysAfterAttempt").forEach(x -> expected.add(x.asLong()));
            assertThat(after).as(name + ": delay after each attempt").isEqualTo(expected);
            List<Long> tiers = new ArrayList<>();
            c.get("tiers").forEach(x -> tiers.add(x.asLong()));
            assertThat(s.retryTiers()).as(name + ": tiers").isEqualTo(tiers);
        }
    }

    @Test
    void attemptOfADeliveryMatchesTheFixture() throws Exception {
        for (JsonNode c : fixture().get("attempts")) {
            assertThat(DelayedRetry.attempt(map(c.get("headers")), c.get("group").asText(), c.get("maxAttempts").asInt())).as(c.toString()).isEqualTo(c.get("attempt").asInt());
        }
        assertThat(DelayedRetry.attempt(null, "g", 3)).isEqualTo(1);
        assertThat(DelayedRetry.attempt(Map.of("x-pso-attempt", "99999999999999999999", "x-pso-group", "g"), "g", 3)).isEqualTo(3);
    }

    @Test
    void retryHeadersMatchTheFixture() throws Exception {
        for (JsonNode c : fixture().get("retryHeaders")) {
            Map<String, String> got = DelayedRetry.retryHeaders(map(c.get("original")), c.get("channel").asText(), c.get("group").asText(), c.get("nextAttempt").asInt(),
                c.get("nowMs").asLong(), c.get("delayMs").asLong());
            assertThat(got).isEqualTo(map(c.get("scheduled")));
        }
    }

    @Test
    void configurationMatchesTheFixture() throws Exception {
        JsonNode cfg = fixture().get("config");
        for (JsonNode c : cfg.get("valid")) {
            DelayedRetry.validate(c.get("mode").asText(), delays(c), true, c.has("maxAttempts") ? c.get("maxAttempts").asInt() : 3, 1000, 30_000, 2.0);
        }
        for (JsonNode c : cfg.get("invalid")) {
            assertThatThrownBy(() -> {
                List<Long> d = delays(c); // "not a duration" fails here
                new DispatchRuntime.Settings("svc-service", 1, 10, true, c.has("maxAttempts") ? c.get("maxAttempts").asInt() : 3, 1000, 30_000, 2.0, true, Envelope.MAX_BYTES, 1000, 1000,
                    c.get("mode").asText(), d);
            }).as(c.get("reason").asText()).isInstanceOfSatisfying(DispatchException.class, e -> assertThat(e.code()).isEqualTo("PSO_DISPATCH_RETRY"));
        }
        assertThat(DelayedRetry.parseDuration("250ms")).isEqualTo(250);
        assertThat(DelayedRetry.parseDuration("5m")).isEqualTo(300_000);
        assertThat(DelayedRetry.parseDuration("2h")).isEqualTo(7_200_000);
    }

    @Test
    void settingsStaySourceCompatibleAndDefaultToInline() {
        DispatchRuntime.Settings old = new DispatchRuntime.Settings("svc-service", 1, 10, true, 3, 1000, 30_000, 2.0, true, Envelope.MAX_BYTES, 1000, 1000);
        assertThat(old.retryMode()).isEqualTo("inline");
        assertThat(old.delayedRetry()).isFalse();
        assertThat(old.retryDelaysMillis()).isEmpty();
        assertThat(new DispatchRuntime.Settings("svc-service").retryMode()).isEqualTo("inline");
        assertThat(new DispatchAdapter.Subscription("c", "g", 1, 10, d -> { }).retryTiers()).isEmpty();
        assertThat(new MemoryAdapter().delayedRetry()).as("the in-process adapter has no broker to schedule on").isFalse();
    }

    // ------------------------------------------------------------------ the runtime against a scripted transport

    /** One delivery handed to the runtime and what the runtime did with it. */
    static final class Script implements DispatchAdapter {
        final boolean delayed;
        volatile Subscription sub;
        final List<Map<String, String>> dead = new CopyOnWriteArrayList<>();
        final List<Object[]> scheduled = new CopyOnWriteArrayList<>();
        final AtomicInteger acks = new AtomicInteger(), nacks = new AtomicInteger();
        volatile boolean failScheduling;

        Script(boolean delayed) {
            this.delayed = delayed;
        }

        @Override public Capabilities capabilities() { return new Capabilities("script", "test", "none", false); }
        @Override public boolean delayedRetry() { return delayed; }
        @Override public void connect() { }
        @Override public PublishResult publish(String channel, Envelope envelope, PublishOptions options) { throw new UnsupportedOperationException(); }

        @Override
        public PublishResult publishRaw(String channel, byte[] body, PublishOptions options) {
            Map<String, String> h = new HashMap<>(options.headers());
            h.put("channel", channel);
            dead.add(h);
            return new PublishResult("x", channel, "script", "0", "test");
        }

        @Override public SubscriptionHandle subscribe(Subscription s) { sub = s; return t -> { }; }
        @Override public Health health() { return new Health(true, "test"); }
        @Override public void close() { }

        /** delivers and returns the retry headers when the runtime scheduled a retry */
        Map<String, String> deliver(byte[] body, Map<String, String> headers) throws Exception {
            Object[] before = {scheduled.size()};
            sub.handler().onMessage(new Delivery() {
                @Override public String channel() { return sub.channel(); }
                @Override public byte[] body() { return body; }
                @Override public Map<String, String> headers() { return headers; }
                @Override public void ack() { acks.incrementAndGet(); }
                @Override public void nack() { nacks.incrementAndGet(); }

                @Override
                public void retryLater(long delayMillis, Map<String, String> h) {
                    if (failScheduling) {
                        throw new DispatchException("PSO_DISPATCH_PUBLISH_FAILED", "broker down");
                    }
                    scheduled.add(new Object[] {delayMillis, h});
                    acks.incrementAndGet();
                }
            });
            if (scheduled.size() > (int) before[0]) {
                @SuppressWarnings("unchecked")
                Map<String, String> h = (Map<String, String>) scheduled.get(scheduled.size() - 1)[1];
                return h;
            }
            return null;
        }
    }

    static Events.Registry registry() {
        Events.Registry reg = new Events.Registry();
        reg.add(new Events.Decl("t.event", 1, "orders", null, "full", null, true, null));
        return reg;
    }

    static DispatchRuntime.Settings delayedSettings(int maxAttempts) {
        return new DispatchRuntime.Settings("svc-service", 1, 10, true, maxAttempts, 1000, 30_000, 2.0, true, Envelope.MAX_BYTES, 1000, 1000, "delayed", List.of(500L, 2000L));
    }

    @Test
    void delayedModeRunsTheHandlerOnceSchedulesTheNextAttemptAndDeadLettersTheLast() throws Exception {
        Script tx = new Script(true);
        List<Integer> attempts = new CopyOnWriteArrayList<>();
        List<Integer> spans = new CopyOnWriteArrayList<>();
        DispatchRuntime rt = new DispatchRuntime(delayedSettings(3), tx, registry(), null, M).tracing(new DispatchTracing() {
            @Override public Envelope.Trace current() { return null; }
            @Override public Scope producer(String type, String channel) { return NO_SCOPE; }
            @Override public Scope relay(Envelope envelope, String channel) { return NO_SCOPE; }

            @Override
            public Scope consumer(Envelope envelope, String channel, String group, int attempt) {
                spans.add(attempt);
                return NO_SCOPE;
            }
        });
        rt.register("t.event", "billing", 1, (p, c) -> {
            attempts.add(c.attempt());
            throw new IllegalStateException("boom");
        });
        rt.start();
        assertThat(tx.sub.retryTiers()).as("the tiers the adapter declares").containsExactly(500L, 2000L);
        byte[] body = Envelope.create("t.event", 1, "svc-service", M.createObjectNode().put("n", 1), null, null, null, "evt-1").bytes();
        long t0 = System.currentTimeMillis();
        Map<String, String> h1 = tx.deliver(body, Map.of("x-pso-signature", "v1=abc"));
        assertThat(attempts).containsExactly(1);
        assertThat((Long) tx.scheduled.get(0)[0]).isEqualTo(500L);
        assertThat(h1).containsEntry("x-pso-attempt", "2").containsEntry("x-pso-group", "billing").containsEntry("x-pso-original-channel", "orders").containsEntry("x-pso-signature", "v1=abc");
        assertThat(Long.parseLong(h1.get("x-pso-retry-due"))).isBetween(t0 + 500, System.currentTimeMillis() + 500);
        Map<String, String> h2 = tx.deliver(body, h1); // the broker hands the scheduled copy back
        assertThat(attempts).containsExactly(1, 2);
        assertThat((Long) tx.scheduled.get(1)[0]).isEqualTo(2000L);
        assertThat(h2).containsEntry("x-pso-attempt", "3");
        assertThat(tx.deliver(body, h2)).as("the last attempt is not scheduled").isNull();
        assertThat(attempts).containsExactly(1, 2, 3);
        assertThat(spans).as("tracing sees the attempt from the header").containsExactly(1, 2, 3);
        assertThat(tx.dead).hasSize(1);
        assertThat(tx.dead.get(0)).containsEntry("x-pso-attempts", "3").containsEntry("x-pso-reason", "handler-failed:IllegalStateException").containsEntry("channel", "orders.dlq")
            .containsEntry("x-pso-group", "billing").containsEntry("x-pso-original-channel", "orders");
        assertThat(rt.metrics().retried()).isEqualTo(2);
        assertThat(rt.metrics().deadLettered()).isEqualTo(1);
        assertThat(tx.nacks.get()).isZero();
        rt.stop();
    }

    @Test
    void delayedModeSuccessOnARedeliveryAndSchedulingFailureGivesTheMessageBack() throws Exception {
        Script tx = new Script(true);
        AtomicInteger calls = new AtomicInteger();
        List<ConsumeContext> seen = new CopyOnWriteArrayList<>();
        DispatchRuntime rt = new DispatchRuntime(delayedSettings(3), tx, registry(), null, M);
        rt.register("t.event", "billing", 1, (p, c) -> {
            seen.add(c);
            if (calls.incrementAndGet() <= 2) {
                throw new IllegalStateException("boom");
            }
        });
        rt.start();
        byte[] body = Envelope.create("t.event", 1, "svc-service", M.createObjectNode().put("n", 1), null, null, null, "evt-2").bytes();
        tx.failScheduling = true;
        assertThat(tx.deliver(body, Map.of())).isNull();
        assertThat(tx.nacks.get()).as("not scheduled: given back to the transport, same attempt").isEqualTo(1);
        tx.failScheduling = false;
        Map<String, String> h = tx.deliver(body, Map.of()); // the transport's redelivery: attempt 1 again (claim was released)
        assertThat(h).containsEntry("x-pso-attempt", "2");
        assertThat(tx.deliver(body, h)).isNull();
        assertThat(seen).extracting(ConsumeContext::attempt).containsExactly(1, 1, 2);
        assertThat(rt.metrics().consumed()).isEqualTo(1);
        assertThat(tx.dead).isEmpty();
        assertThat(tx.deliver(body, h)).as("a later redelivery is a duplicate").isNull();
        assertThat(rt.metrics().duplicates()).isEqualTo(1);
        rt.stop();
    }

    @Test
    void aTransportWithoutDelayedRetryRefusesDelayedMode() {
        DispatchRuntime rt = new DispatchRuntime(delayedSettings(3), new MemoryAdapter(), registry(), null, M);
        rt.register("t.event", "billing", 1, (p, c) -> { });
        assertThatThrownBy(rt::start).isInstanceOfSatisfying(DispatchException.class, e -> assertThat(e.code()).isEqualTo("PSO_DISPATCH_RETRY_MODE"));
    }

    @Test
    void inlineModeIsUnchangedAndDeclaresNoTopology() throws Exception {
        Script tx = new Script(false);
        List<Integer> attempts = new CopyOnWriteArrayList<>();
        DispatchRuntime rt = new DispatchRuntime(new DispatchRuntime.Settings("svc-service", 1, 10, true, 3, 5, 10, 2.0, true, Envelope.MAX_BYTES, 1000, 1000), tx, registry(), null, M);
        rt.register("t.event", "billing", 1, (p, c) -> {
            attempts.add(c.attempt());
            throw new IllegalStateException("boom");
        });
        rt.start();
        assertThat(tx.sub.retryTiers()).isEmpty();
        byte[] body = Envelope.create("t.event", 1, "svc-service", M.createObjectNode().put("n", 1), null, null, null, "evt-3").bytes();
        assertThat(tx.deliver(body, Map.of())).isNull();
        assertThat(attempts).as("in-process retries").containsExactly(1, 2, 3);
        assertThat(tx.scheduled).isEmpty();
        assertThat(tx.dead.get(0)).containsEntry("x-pso-attempts", "3");
        rt.stop();
    }
}
