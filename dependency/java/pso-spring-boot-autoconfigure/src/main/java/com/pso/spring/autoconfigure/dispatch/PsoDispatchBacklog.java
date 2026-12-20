package com.pso.spring.autoconfigure.dispatch;

import com.pso.dispatch.BacklogProbe;
import com.pso.dispatch.BacklogSampler;
import com.pso.dispatch.DispatchException;
import com.pso.dispatch.DispatchRuntime;
import com.pso.spring.autoconfigure.PsoProperties;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.Consumer;
import org.springframework.boot.convert.DurationStyle;
import org.springframework.context.SmartLifecycle;
import org.springframework.core.env.Environment;

/**
 * Consumer lag / pending and dead-letter depth of the consumer groups this service runs, sampled from the broker by a
 * {@link BacklogSampler} on its own background thread (never on the message path). Started right after the consumers (the targets are
 * known only then) and stopped before them. Off when {@code pso.dispatch.observability.enabled=false}, when
 * {@code pso.dispatch.observability.backlog-interval=0} or when the provider cannot answer ({@link BacklogProbe}).
 */
public final class PsoDispatchBacklog implements SmartLifecycle {

    private final DispatchRuntime runtime;
    private final BacklogSampler.Settings settings;
    private final boolean enabled;
    private final List<Consumer<BacklogSampler.Snapshot>> listeners = new CopyOnWriteArrayList<>();
    private volatile BacklogSampler sampler;

    public PsoDispatchBacklog(DispatchRuntime runtime, BacklogSampler.Settings settings, boolean enabled) {
        this.runtime = runtime;
        this.settings = settings;
        this.enabled = enabled && settings.enabled() && runtime.adapter() instanceof BacklogProbe;
    }

    /**
     * Reads {@code pso.dispatch.observability.backlog-interval / backlog-timeout} (or the Node runtime's variables
     * PSO_DISPATCH_BACKLOG_INTERVAL / PSO_DISPATCH_BACKLOG_TIMEOUT when the properties are not set); invalid values stop start-up.
     */
    static PsoDispatchBacklog create(DispatchRuntime runtime, PsoProperties.Dispatch d, Environment env) {
        Duration interval = d.getObservability().getBacklogInterval();
        Duration timeout = d.getObservability().getBacklogTimeout();
        if (!env.containsProperty("pso.dispatch.observability.backlog-interval") && env.getProperty("PSO_DISPATCH_BACKLOG_INTERVAL") != null) {
            interval = duration("PSO_DISPATCH_BACKLOG_INTERVAL", env.getProperty("PSO_DISPATCH_BACKLOG_INTERVAL"));
        }
        if (!env.containsProperty("pso.dispatch.observability.backlog-timeout") && env.getProperty("PSO_DISPATCH_BACKLOG_TIMEOUT") != null) {
            timeout = duration("PSO_DISPATCH_BACKLOG_TIMEOUT", env.getProperty("PSO_DISPATCH_BACKLOG_TIMEOUT"));
        }
        BacklogSampler.Settings settings;
        try {
            settings = BacklogSampler.Settings.of(interval, timeout);
        } catch (DispatchException e) {
            throw new IllegalStateException(e.code() + ": pso.dispatch.observability." + e.getMessage(), e);
        }
        return new PsoDispatchBacklog(runtime, settings, d.getObservability().isEnabled());
    }

    private static Duration duration(String name, String value) {
        try {
            return DurationStyle.detectAndParse(value.trim());
        } catch (RuntimeException e) {
            throw new IllegalStateException("PSO_DISPATCH_BACKLOG: " + name + " must be a duration such as 15s or 0s");
        }
    }

    public BacklogSampler.Settings settings() {
        return settings;
    }

    /** Whether sampling runs (enabled, interval above 0 and a provider that can answer). */
    public boolean enabled() {
        return enabled;
    }

    /** The last complete sample; null before the first one (or when sampling is off). */
    public BacklogSampler.Snapshot snapshot() {
        BacklogSampler s = sampler;
        return s == null ? null : s.snapshot();
    }

    /** Called after every complete sample (on the sampler's thread). */
    public void onSample(Consumer<BacklogSampler.Snapshot> listener) {
        listeners.add(listener);
    }

    @Override
    public synchronized void start() {
        if (sampler != null || !enabled) {
            return;
        }
        BacklogSampler s = new BacklogSampler((BacklogProbe) runtime.adapter(), runtime.adapter().capabilities().provider(), runtime.consumerGroups(), settings,
            runtime.settings().deadLetterEnabled());
        s.onSample(snap -> listeners.forEach(l -> {
            try {
                l.accept(snap);
            } catch (RuntimeException e) {
                // a failing listener never stops sampling nor the other listeners
            }
        }));
        sampler = s;
        s.start();
    }

    @Override
    public synchronized void stop() {
        BacklogSampler s = sampler;
        sampler = null;
        if (s != null) {
            s.stop();
        }
    }

    @Override
    public boolean isRunning() {
        return sampler != null;
    }

    @Override
    public int getPhase() {
        return Integer.MAX_VALUE - 99; // after the consumers started (PsoEventHandlerRegistrar), stopped before them
    }
}
