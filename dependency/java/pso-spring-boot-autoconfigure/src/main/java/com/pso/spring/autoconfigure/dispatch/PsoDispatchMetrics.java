package com.pso.spring.autoconfigure.dispatch;

import com.pso.dispatch.BacklogSampler;
import com.pso.dispatch.PsoDispatch;
import io.micrometer.core.instrument.FunctionCounter;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Tags;
import io.micrometer.core.instrument.binder.MeterBinder;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.ToDoubleFunction;

/**
 * Publishes the dispatch runtime's counters (and the outbox relay's, when present) as Micrometer meters, so they reach OpenTelemetry through
 * the registry the application already has. Only real counters are bound; the broker's health is a 1/0 gauge of the adapter's own probe.
 * Consumer lag, pending and dead-letter depth are bound only as the broker reported them (see {@link PsoDispatchBacklog}): gauges
 * {@code pso.dispatch.consumer_lag} / {@code pso.dispatch.consumer_pending} (tags {@code channel}, {@code group}) and
 * {@code pso.dispatch.dead_letter_depth} (tag {@code channel} = {@code <channel>.dlq}). A value the broker could not give is no series
 * at all (the gauge is removed until it is known again), never a 0.
 */
public final class PsoDispatchMetrics implements MeterBinder {

    static final String LAG = "pso.dispatch.consumer_lag";
    static final String PENDING = "pso.dispatch.consumer_pending";
    static final String DEPTH = "pso.dispatch.dead_letter_depth";

    private final PsoDispatch dispatch;
    private final Outbox outbox;
    private final PsoDispatchBacklog backlog;
    private final List<MeterRegistry> registries = new CopyOnWriteArrayList<>();
    /** one holder per series; its gauges (one per bound registry) exist only while the value is known */
    private final Map<String, Series> series = new LinkedHashMap<>();

    private static final class Series {
        final String name;
        final Tags tags;
        volatile double value;
        final Map<MeterRegistry, Gauge> gauges = new LinkedHashMap<>();

        Series(String name, Tags tags) {
            this.name = name;
            this.tags = tags;
        }
    }

    public PsoDispatchMetrics(PsoDispatch dispatch, Outbox outbox) {
        this(dispatch, outbox, null);
    }

    public PsoDispatchMetrics(PsoDispatch dispatch, Outbox outbox, PsoDispatchBacklog backlog) {
        this.dispatch = dispatch;
        this.outbox = outbox;
        this.backlog = backlog;
        if (backlog != null) {
            backlog.onSample(this::update);
        }
    }

    private static void counter(MeterRegistry r, String name, String description, PsoDispatch d, ToDoubleFunction<PsoDispatch.Metrics> f) {
        FunctionCounter.builder(name, d, x -> f.applyAsDouble(x.metrics())).description(description).register(r);
    }

    @Override
    public void bindTo(MeterRegistry r) {
        counter(r, "pso.dispatch.published", "Events published", dispatch, PsoDispatch.Metrics::published);
        counter(r, "pso.dispatch.publish.failures", "Failed publications", dispatch, PsoDispatch.Metrics::publishFailed);
        counter(r, "pso.dispatch.consumed", "Events handled successfully", dispatch, PsoDispatch.Metrics::consumed);
        counter(r, "pso.dispatch.handler.failures", "Handler failures", dispatch, PsoDispatch.Metrics::failed);
        counter(r, "pso.dispatch.retries", "Retry attempts", dispatch, PsoDispatch.Metrics::retried);
        counter(r, "pso.dispatch.dead.lettered", "Events moved to the dead-letter channel", dispatch, PsoDispatch.Metrics::deadLettered);
        counter(r, "pso.dispatch.duplicates", "Duplicate deliveries suppressed", dispatch, PsoDispatch.Metrics::duplicates);
        counter(r, "pso.dispatch.poison", "Poison messages", dispatch, PsoDispatch.Metrics::poison);
        FunctionCounter.builder("pso.dispatch.processing.time", dispatch, d -> d.metrics().processingTotalMillis()).baseUnit("milliseconds").description("Total handler time").register(r);
        Gauge.builder("pso.dispatch.processing.max", dispatch, d -> d.metrics().processingMaxMillis()).baseUnit("milliseconds").register(r);
        Gauge.builder("pso.dispatch.broker.up", dispatch, d -> {
            try {
                return d.health().up() ? 1 : 0;
            } catch (RuntimeException e) {
                return 0;
            }
        }).description("1 when the adapter's own health probe answers up").register(r);
        if (outbox != null) {
            FunctionCounter.builder("pso.outbox.relayed", outbox, Outbox::relayed).description("Outbox events published to the broker").register(r);
            FunctionCounter.builder("pso.outbox.failures", outbox, Outbox::failures).description("Outbox relay attempts that failed").register(r);
            FunctionCounter.builder("pso.outbox.gave.up", outbox, Outbox::gaveUp).description("Outbox events marked failed after the maximum attempts").register(r);
        }
        if (backlog != null) {
            registries.add(r);
            BacklogSampler.Snapshot last = backlog.snapshot();
            if (last != null) {
                update(last);
            }
        }
    }

    /** Applies a sample: known values are set (their gauges registered on first sight), unknown ones lose their gauges. */
    synchronized void update(BacklogSampler.Snapshot s) {
        for (BacklogSampler.ConsumerBacklog c : s.consumers()) {
            Tags tags = Tags.of("channel", c.channel(), "group", c.group());
            set(LAG, tags, c.lag(), "Messages of the channel the consumer group has not received yet (read from the broker)");
            set(PENDING, tags, c.pending(), "Messages delivered to the consumer group and not acknowledged yet (read from the broker)");
        }
        for (BacklogSampler.DeadLetterDepth d : s.deadLetters()) {
            set(DEPTH, Tags.of("channel", d.deadLetterChannel()), d.depth(), "Messages held in the dead-letter channel (read from the broker)");
        }
    }

    private void set(String name, Tags tags, Long value, String description) {
        String key = name + tags;
        Series x = series.computeIfAbsent(key, k -> new Series(name, tags));
        if (value == null) {
            x.gauges.forEach((registry, gauge) -> registry.remove(gauge));
            x.gauges.clear();
            return;
        }
        x.value = value;
        for (MeterRegistry r : registries) {
            x.gauges.computeIfAbsent(r, reg -> Gauge.builder(name, x, h -> h.value).tags(tags).description(description).register(reg));
        }
    }
}
