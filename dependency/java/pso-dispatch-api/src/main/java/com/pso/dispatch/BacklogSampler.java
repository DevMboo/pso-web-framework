package com.pso.dispatch;

import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;

/**
 * Samples consumer lag / pending and dead-letter depth from a {@link BacklogProbe} on its own timer (one daemon thread), never on the
 * message path. Every broker question has a deadline; a tick is skipped while a question of an earlier tick is still unanswered (so an
 * unreachable broker never piles up requests); a value that could not be read is {@code null} with a short reason (an error code or
 * exception type, never a message, which can carry an address), never a zero. The first sample is taken at start. A service that
 * consumes nothing has an empty, complete sample. Dead-letter depth is not asked when dead letters are disabled.
 *
 * <p>The same semantics and defaults as the Node runtime (packages/dispatch/src/backlog.ts): interval 15 s, deadline min(2 s, interval),
 * interval 0 = off.
 */
public final class BacklogSampler implements AutoCloseable {

    public static final Duration DEFAULT_INTERVAL = Duration.ofSeconds(15);
    public static final Duration DEFAULT_TIMEOUT = Duration.ofSeconds(2);

    /**
     * @param interval 0 (off) or 1 s .. 1 h
     * @param timeout  deadline of each broker question: 100 ms .. 30 s and not above the interval
     */
    public record Settings(Duration interval, Duration timeout) {
        public Settings {
            if (interval == null || interval.isNegative() || (!interval.isZero() && (interval.compareTo(Duration.ofSeconds(1)) < 0 || interval.compareTo(Duration.ofHours(1)) > 0))) {
                throw new DispatchException("PSO_DISPATCH_BACKLOG", "backlog-interval must be 0 (off) or between 1s and 1h");
            }
            if (timeout == null || timeout.compareTo(Duration.ofMillis(100)) < 0 || timeout.compareTo(Duration.ofSeconds(30)) > 0) {
                throw new DispatchException("PSO_DISPATCH_BACKLOG", "backlog-timeout must be between 100ms and 30s");
            }
            if (!interval.isZero() && timeout.compareTo(interval) > 0) {
                throw new DispatchException("PSO_DISPATCH_BACKLOG", "backlog-timeout must not exceed backlog-interval");
            }
        }

        /** @param timeout null = the default deadline, min(2 s, interval) */
        public static Settings of(Duration interval, Duration timeout) {
            Duration i = interval == null ? DEFAULT_INTERVAL : interval;
            Duration t = timeout != null ? timeout : i.isZero() || DEFAULT_TIMEOUT.compareTo(i) <= 0 ? DEFAULT_TIMEOUT : i;
            return new Settings(i, t);
        }

        public static Settings defaults() {
            return of(DEFAULT_INTERVAL, null);
        }

        public boolean enabled() {
            return !interval.isZero();
        }
    }

    /** A (channel, consumer group) this service consumes. */
    public record Target(String channel, String group) {
    }

    public record ConsumerBacklog(String channel, String group, Long lag, Long pending, String error) {
    }

    public record DeadLetterDepth(String channel, String deadLetterChannel, Long depth, String error) {
    }

    public record Snapshot(String provider, Instant sampledAt, long durationMillis, long intervalMillis, List<ConsumerBacklog> consumers, List<DeadLetterDepth> deadLetters) {
        public Snapshot {
            consumers = List.copyOf(consumers);
            deadLetters = List.copyOf(deadLetters);
        }
    }

    private final BacklogProbe probe;
    private final String provider;
    private final List<Target> targets;
    private final List<String> deadLetterChannels;
    private final Settings settings;
    private final List<Consumer<Snapshot>> listeners = new CopyOnWriteArrayList<>();
    /** broker questions sent and not answered yet (a timed-out question may still be running in the client) */
    private final AtomicInteger outstanding = new AtomicInteger();
    private ScheduledExecutorService timer;
    private ExecutorService questions;
    private volatile Snapshot last;
    private volatile boolean stopped;

    /** @param deadLetter false when dead letters are disabled: their depth is then never asked */
    public BacklogSampler(BacklogProbe probe, String provider, List<Target> targets, Settings settings, boolean deadLetter) {
        this.probe = probe;
        this.provider = provider;
        this.settings = settings == null ? Settings.defaults() : settings;
        this.targets = List.copyOf(new LinkedHashSet<>(targets == null ? List.of() : targets));
        Set<String> dl = new LinkedHashSet<>();
        if (deadLetter) {
            this.targets.forEach(t -> dl.add(t.channel()));
        }
        this.deadLetterChannels = List.copyOf(dl);
    }

    public Settings settings() {
        return settings;
    }

    public List<Target> targets() {
        return targets;
    }

    /** Called (on the sampler's thread) after every complete sample; a failing listener never stops sampling. */
    public BacklogSampler onSample(Consumer<Snapshot> listener) {
        listeners.add(listener);
        return this;
    }

    /** Samples now (in the background) and then every interval. Does nothing when the interval is 0 (off). */
    public synchronized void start() {
        if (timer != null || stopped || !settings.enabled()) {
            return;
        }
        if (targets.isEmpty()) {
            // a service that only publishes consumes nothing here: there is nothing to ask the broker, and that is a complete answer
            publish(new Snapshot(provider, Instant.now(), 0, settings.interval().toMillis(), List.of(), List.of()));
            return;
        }
        questions();
        timer = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "pso-dispatch-backlog");
            t.setDaemon(true);
            return t;
        });
        timer.scheduleWithFixedDelay(() -> {
            try {
                tick();
            } catch (RuntimeException e) {
                // never ends the timer
            }
        }, 0, settings.interval().toMillis(), TimeUnit.MILLISECONDS);
    }

    @Override
    public void close() {
        stop();
    }

    public synchronized void stop() {
        stopped = true;
        if (timer != null) {
            timer.shutdownNow();
            timer = null;
        }
        if (questions != null) {
            questions.shutdown(); // a question still running in a client finishes on its own (virtual thread)
            questions = null;
        }
    }

    /** The last complete sample; null before the first one finished. */
    public Snapshot snapshot() {
        return last;
    }

    /** One sample now, on the caller's thread (also what the timer runs). Null when skipped: an earlier question is still unanswered. */
    public Snapshot sampleNow() {
        return tick();
    }

    private synchronized ExecutorService questions() {
        if (questions == null) {
            questions = Executors.newThreadPerTaskExecutor(Thread.ofVirtual().name("pso-dispatch-backlog-q", 0).factory());
        }
        return questions;
    }

    private synchronized Snapshot tick() {
        if (stopped || outstanding.get() > 0) {
            return null;
        }
        if (targets.isEmpty()) {
            Snapshot s = new Snapshot(provider, Instant.now(), 0, settings.interval().toMillis(), List.of(), List.of());
            publish(s);
            return s;
        }
        long t0 = System.currentTimeMillis();
        long deadline = System.nanoTime() + settings.timeout().toNanos();
        List<CompletableFuture<BacklogProbe.Backlog>> lagAsked = new ArrayList<>();
        for (Target t : targets) {
            lagAsked.add(ask(() -> probe.consumerBacklog(t.channel(), t.group())));
        }
        List<CompletableFuture<Long>> depthAsked = new ArrayList<>();
        for (String channel : deadLetterChannels) {
            depthAsked.add(ask(() -> probe.deadLetterDepth(channel + ".dlq")));
        }
        List<ConsumerBacklog> consumers = new ArrayList<>();
        for (int i = 0; i < targets.size(); i++) {
            Target t = targets.get(i);
            try {
                BacklogProbe.Backlog b = await(lagAsked.get(i), deadline);
                consumers.add(new ConsumerBacklog(t.channel(), t.group(), b == null ? null : b.lag(), b == null ? null : b.pending(), b == null ? "empty" : null));
            } catch (Throwable e) {
                consumers.add(new ConsumerBacklog(t.channel(), t.group(), null, null, reasonOf(e)));
            }
        }
        List<DeadLetterDepth> deadLetters = new ArrayList<>();
        for (int i = 0; i < deadLetterChannels.size(); i++) {
            String channel = deadLetterChannels.get(i);
            try {
                deadLetters.add(new DeadLetterDepth(channel, channel + ".dlq", await(depthAsked.get(i), deadline), null));
            } catch (Throwable e) {
                deadLetters.add(new DeadLetterDepth(channel, channel + ".dlq", null, reasonOf(e)));
            }
        }
        Snapshot s = new Snapshot(provider, Instant.now(), System.currentTimeMillis() - t0, settings.interval().toMillis(), consumers, deadLetters);
        if (!stopped) {
            publish(s);
        }
        return s;
    }

    private void publish(Snapshot s) {
        last = s;
        for (Consumer<Snapshot> l : listeners) {
            try {
                l.accept(s);
            } catch (RuntimeException e) {
                // a listener never stops sampling
            }
        }
    }

    private <T> CompletableFuture<T> ask(Callable<T> op) {
        CompletableFuture<T> f = new CompletableFuture<>();
        outstanding.incrementAndGet();
        try {
            questions().execute(() -> {
                try {
                    f.complete(op.call());
                } catch (Throwable e) {
                    f.completeExceptionally(e);
                } finally {
                    outstanding.decrementAndGet();
                }
            });
        } catch (RuntimeException e) {
            outstanding.decrementAndGet();
            f.completeExceptionally(e);
        }
        return f;
    }

    private static <T> T await(CompletableFuture<T> f, long deadlineNanos) throws Throwable {
        try {
            return f.get(Math.max(0, deadlineNanos - System.nanoTime()), TimeUnit.NANOSECONDS);
        } catch (ExecutionException e) {
            throw e.getCause() != null ? e.getCause() : e;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw e;
        }
    }

    /** A short reason that is safe to show: the error code or the exception type, never its message (which can carry an address). */
    static String reasonOf(Throwable e) {
        if (e instanceof TimeoutException) {
            return "timeout";
        }
        if (e instanceof InterruptedException) {
            return "interrupted";
        }
        if (e instanceof DispatchException d && d.code() != null) {
            return d.code();
        }
        String n = e.getClass().getSimpleName();
        return n.isEmpty() ? "error" : n;
    }
}
