package com.pso.spring.autoconfigure.dispatch;

import static org.assertj.core.api.Assertions.assertThat;

import com.pso.dispatch.DispatchAdapter;
import com.pso.dispatch.PsoDispatch;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.jupiter.api.Test;

class PsoDispatchMetricsTests {

    @Test
    void realCountersAndTheBrokerHealthAreBoundAsMeters() {
        AtomicBoolean up = new AtomicBoolean(true);
        PsoDispatch dispatch = new PsoDispatch() {
            @Override public com.pso.dispatch.DispatchAdapter.PublishResult publish(String type, Object payload, PublishInput in) { throw new UnsupportedOperationException(); }
            @Override public DispatchAdapter.Health health() { return new DispatchAdapter.Health(up.get(), "probe"); }
            @Override public Metrics metrics() { return new Metrics(7, 1, 5, 2, 3, 1, 0, 4, 1, 5, 500, 200); }
        };
        SimpleMeterRegistry r = new SimpleMeterRegistry();
        new PsoDispatchMetrics(dispatch, null).bindTo(r);
        assertThat(r.get("pso.dispatch.published").functionCounter().count()).isEqualTo(7);
        assertThat(r.get("pso.dispatch.consumed").functionCounter().count()).isEqualTo(5);
        assertThat(r.get("pso.dispatch.retries").functionCounter().count()).isEqualTo(3);
        assertThat(r.get("pso.dispatch.dead.lettered").functionCounter().count()).isEqualTo(1);
        assertThat(r.get("pso.dispatch.broker.up").gauge().value()).isEqualTo(1);
        up.set(false);
        assertThat(r.get("pso.dispatch.broker.up").gauge().value()).isEqualTo(0);
        assertThat(r.find("pso.outbox.relayed").meter()).as("no outbox, no outbox meters (not zeros)").isNull();
        assertThat(r.find("pso.dispatch.lag").meter()).as("lag is not measured, so it is not invented").isNull();
    }

    /** an adapter that answers backlog questions from settable values (null = the broker cannot tell, a failure = an exception) */
    static final class FakeBroker implements DispatchAdapter, com.pso.dispatch.BacklogProbe {
        volatile Long lag = 0L, pending = 0L;
        volatile long depth;
        volatile boolean fail;
        volatile long delayMillis;

        @Override public Capabilities capabilities() { return new Capabilities("fake", "none", "none", true); }
        @Override public void connect() { }
        @Override public PublishResult publish(String channel, com.pso.dispatch.Envelope envelope, PublishOptions options) { throw new UnsupportedOperationException(); }
        @Override public PublishResult publishRaw(String channel, byte[] body, PublishOptions options) { throw new UnsupportedOperationException(); }
        @Override public SubscriptionHandle subscribe(Subscription subscription) { return t -> { }; }
        @Override public Health health() { return new Health(true, "fake"); }
        @Override public void close() { }

        @Override
        public Backlog consumerBacklog(String channel, String group) throws Exception {
            if (delayMillis > 0) {
                Thread.sleep(delayMillis);
            }
            if (fail) {
                throw new com.pso.dispatch.DispatchException("PSO_DISPATCH_PROBE", "broker at redis://secret@host failed");
            }
            return new Backlog(lag, pending);
        }

        @Override
        public long deadLetterDepth(String deadLetterChannel) {
            if (fail) {
                throw new IllegalStateException("redis://secret@host");
            }
            return depth;
        }
    }

    static com.pso.dispatch.DispatchRuntime runtime(FakeBroker broker) {
        com.pso.dispatch.Events.Registry reg = new com.pso.dispatch.Events.Registry();
        reg.add(new com.pso.dispatch.Events.Decl("m.created", 1, "m-events", null, "full", null, true, null));
        com.pso.dispatch.DispatchRuntime rt = new com.pso.dispatch.DispatchRuntime(new com.pso.dispatch.DispatchRuntime.Settings("m-service"), broker, reg, null,
            new com.fasterxml.jackson.databind.ObjectMapper());
        rt.register("m.created", "billing", 1, (p, c) -> { });
        rt.register("m.created", "billing", 1, (p, c) -> { });
        rt.start();
        return rt;
    }

    static void until(java.util.function.BooleanSupplier c) throws InterruptedException {
        long end = System.currentTimeMillis() + 10_000;
        while (!c.getAsBoolean() && System.currentTimeMillis() < end) {
            Thread.sleep(20);
        }
        assertThat(c.getAsBoolean()).isTrue();
    }

    @Test
    void consumerLagPendingAndDeadLetterDepthAreGaugesOnlyWhileTheBrokerAnswers() throws Exception {
        FakeBroker broker = new FakeBroker();
        com.pso.dispatch.DispatchRuntime rt = runtime(broker);
        assertThat(rt.consumerGroups()).containsExactly(new com.pso.dispatch.BacklogSampler.Target("m-events", "billing"));
        PsoDispatchBacklog backlog = new PsoDispatchBacklog(rt, com.pso.dispatch.BacklogSampler.Settings.of(java.time.Duration.ofSeconds(1), null), true);
        assertThat(backlog.settings().timeout()).as("default deadline: min(2 s, interval)").isEqualTo(java.time.Duration.ofSeconds(1));
        SimpleMeterRegistry r = new SimpleMeterRegistry();
        new PsoDispatchMetrics(rt, null, backlog).bindTo(r);
        assertThat(r.find("pso.dispatch.consumer_lag").meter()).as("nothing sampled yet: no series").isNull();
        broker.lag = 5L;
        broker.pending = 2L;
        broker.depth = 1;
        backlog.start();
        try {
            until(() -> r.find("pso.dispatch.consumer_lag").tags("channel", "m-events", "group", "billing").gauge() != null);
            assertThat(r.get("pso.dispatch.consumer_lag").tags("channel", "m-events", "group", "billing").gauge().value()).isEqualTo(5);
            assertThat(r.get("pso.dispatch.consumer_pending").tags("channel", "m-events", "group", "billing").gauge().value()).isEqualTo(2);
            assertThat(r.get("pso.dispatch.dead_letter_depth").tags("channel", "m-events.dlq").gauge().value()).isEqualTo(1);
            assertThat(r.find("pso.dispatch.consumer_lag").gauges()).as("one series per (channel, group), however many handlers").hasSize(1);

            broker.lag = 0L;
            until(() -> r.get("pso.dispatch.consumer_lag").gauge().value() == 0);

            // the broker cannot tell the lag (Redis after trimming): the series disappears, it is never reported as 0
            broker.lag = null;
            until(() -> r.find("pso.dispatch.consumer_lag").meter() == null);
            assertThat(r.get("pso.dispatch.consumer_pending").gauge().value()).isEqualTo(2);

            // the broker fails: every series goes away, the reason is a code or a type, never the message
            broker.fail = true;
            until(() -> r.find("pso.dispatch.consumer_pending").meter() == null && r.find("pso.dispatch.dead_letter_depth").meter() == null);
            com.pso.dispatch.BacklogSampler.Snapshot s = backlog.snapshot();
            assertThat(s.consumers().get(0).error()).isEqualTo("PSO_DISPATCH_PROBE");
            assertThat(s.deadLetters().get(0).error()).isEqualTo("IllegalStateException");

            broker.fail = false;
            broker.lag = 3L;
            until(() -> r.find("pso.dispatch.consumer_lag").gauge() != null && r.get("pso.dispatch.consumer_lag").gauge().value() == 3);
        } finally {
            backlog.stop();
        }
    }

    @Test
    void aSlowBrokerTimesOutAndLaterTicksAreSkippedWhileItsQuestionsAreOutstanding() {
        FakeBroker broker = new FakeBroker();
        broker.delayMillis = 1500;
        com.pso.dispatch.DispatchRuntime rt = runtime(broker);
        com.pso.dispatch.BacklogSampler sampler = new com.pso.dispatch.BacklogSampler(broker, "fake", rt.consumerGroups(),
            new com.pso.dispatch.BacklogSampler.Settings(java.time.Duration.ofSeconds(1), java.time.Duration.ofMillis(200)), true);
        try {
            long t0 = System.currentTimeMillis();
            com.pso.dispatch.BacklogSampler.Snapshot first = sampler.sampleNow();
            assertThat(System.currentTimeMillis() - t0).as("bounded by the deadline").isLessThan(1200);
            assertThat(first.consumers().get(0).lag()).isNull();
            assertThat(first.consumers().get(0).error()).isEqualTo("timeout");
            assertThat(first.deadLetters().get(0).depth()).as("the other question answered in time").isEqualTo(0);
            assertThat(sampler.sampleNow()).as("skipped: the earlier question is still unanswered").isNull();
        } finally {
            sampler.stop();
        }
    }

    @Test
    void backlogSettingsAreValidatedAndOffWithoutAProbeOrWithIntervalZero() {
        assertThat(com.pso.dispatch.BacklogSampler.Settings.defaults().interval()).isEqualTo(java.time.Duration.ofSeconds(15));
        assertThat(com.pso.dispatch.BacklogSampler.Settings.defaults().timeout()).isEqualTo(java.time.Duration.ofSeconds(2));
        assertThat(com.pso.dispatch.BacklogSampler.Settings.of(java.time.Duration.ZERO, null).enabled()).isFalse();
        org.assertj.core.api.Assertions.assertThatThrownBy(() -> com.pso.dispatch.BacklogSampler.Settings.of(java.time.Duration.ofMillis(500), null))
            .hasMessageContaining("backlog-interval");
        org.assertj.core.api.Assertions.assertThatThrownBy(() -> com.pso.dispatch.BacklogSampler.Settings.of(java.time.Duration.ofSeconds(5), java.time.Duration.ofMillis(50)))
            .hasMessageContaining("backlog-timeout");
        org.assertj.core.api.Assertions.assertThatThrownBy(() -> com.pso.dispatch.BacklogSampler.Settings.of(java.time.Duration.ofSeconds(1), java.time.Duration.ofSeconds(2)))
            .hasMessageContaining("must not exceed");
        FakeBroker broker = new FakeBroker();
        com.pso.dispatch.DispatchRuntime rt = runtime(broker);
        assertThat(new PsoDispatchBacklog(rt, com.pso.dispatch.BacklogSampler.Settings.of(java.time.Duration.ZERO, null), true).enabled()).isFalse();
        assertThat(new PsoDispatchBacklog(rt, com.pso.dispatch.BacklogSampler.Settings.defaults(), false).enabled()).as("pso.dispatch.observability.enabled=false").isFalse();
        assertThat(new PsoDispatchBacklog(rt, com.pso.dispatch.BacklogSampler.Settings.defaults(), true).enabled()).isTrue();
    }
}
