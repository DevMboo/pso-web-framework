package com.pso.dispatch;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.pso.dispatch.DispatchAdapter.Delivery;
import com.pso.dispatch.DispatchAdapter.Health;
import com.pso.dispatch.DispatchAdapter.PublishOptions;
import com.pso.dispatch.DispatchAdapter.PublishResult;
import com.pso.dispatch.DispatchAdapter.Subscription;
import com.pso.dispatch.DispatchAdapter.SubscriptionHandle;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The delivery runtime: contract validation on publish; on consume parsing, version and schema checks, idempotency, in-process retry
 * with backoff, dead-lettering to {@code <channel>.dlq} and acknowledgement only AFTER the handler succeeded. Identical in behavior to
 * the TypeScript runtime. By default retries are in-process: the message stays unacknowledged while it is retried. With retry mode
 * {@code delayed} each delivery runs the handler once and a failure is handed to the broker's delay topology ({@link DelayedRetry}).
 */
public final class DispatchRuntime implements PsoDispatch {

    private static final Logger LOG = LoggerFactory.getLogger(DispatchRuntime.class);

    /**
     * @param retryMode         {@code "inline"} (default: in-process backoff while the message stays unacknowledged) or {@code "delayed"}
     *                          (broker-side delayed redelivery, see {@link DelayedRetry})
     * @param retryDelaysMillis explicit delays after attempt 1, 2, ... (the last one repeats); empty = the backoff numbers
     */
    public record Settings(String source, int concurrency, int batchSize, boolean retryEnabled, int maxAttempts, long initialDelayMillis, long maxDelayMillis,
                           double multiplier, boolean deadLetterEnabled, int maxMessageBytes, long idempotencyTtlMillis, long shutdownTimeoutMillis,
                           String retryMode, List<Long> retryDelaysMillis) {
        public Settings {
            retryMode = DelayedRetry.mode(retryMode);
            retryDelaysMillis = retryDelaysMillis == null ? List.of() : List.copyOf(retryDelaysMillis);
            DelayedRetry.validate(retryMode, retryDelaysMillis, retryEnabled, maxAttempts, initialDelayMillis, maxDelayMillis, multiplier);
        }

        public Settings(String source, int concurrency, int batchSize, boolean retryEnabled, int maxAttempts, long initialDelayMillis, long maxDelayMillis,
                        double multiplier, boolean deadLetterEnabled, int maxMessageBytes, long idempotencyTtlMillis, long shutdownTimeoutMillis) {
            this(source, concurrency, batchSize, retryEnabled, maxAttempts, initialDelayMillis, maxDelayMillis, multiplier, deadLetterEnabled, maxMessageBytes,
                idempotencyTtlMillis, shutdownTimeoutMillis, DelayedRetry.INLINE, List.of());
        }

        public Settings(String source) {
            this(source, 1, 10, true, 3, 1000, 30_000, 2.0, true, Envelope.MAX_BYTES, 24L * 3600_000, 10_000);
        }

        public boolean delayedRetry() {
            return DelayedRetry.DELAYED.equals(retryMode);
        }

        /** The delay after the failure of attempt n (explicit delays, otherwise the backoff numbers). */
        public long delayFor(int n) {
            return DelayedRetry.delayFor(n, retryDelaysMillis, initialDelayMillis, maxDelayMillis, multiplier);
        }

        /** The distinct delays the broker topology needs (delayed mode); empty when nothing is ever scheduled. */
        public List<Long> retryTiers() {
            return DelayedRetry.tiers(retryDelaysMillis, retryEnabled, maxAttempts, initialDelayMillis, maxDelayMillis, multiplier);
        }
    }

    @FunctionalInterface
    public interface Handler {
        void handle(JsonNode payload, ConsumeContext context) throws Exception;
    }

    private record Reg(String type, String group, int concurrency, Handler handler) {
    }

    private final Settings settings;
    private final DispatchAdapter adapter;
    private final Events.Registry registry;
    private final IdempotencyStore idem;
    private final ObjectMapper mapper;
    private final List<Reg> handlers = new ArrayList<>();
    private final List<SubscriptionHandle> handles = new ArrayList<>();
    private final AtomicLong published = new AtomicLong(), publishFailed = new AtomicLong(), consumed = new AtomicLong(), failed = new AtomicLong(), retried = new AtomicLong(),
        deadLettered = new AtomicLong(), dropped = new AtomicLong(), duplicates = new AtomicLong(), poison = new AtomicLong(), pCount = new AtomicLong(), pTotal = new AtomicLong(), pMax = new AtomicLong();
    private final AtomicLong untrusted = new AtomicLong(), unverified = new AtomicLong();
    private final AtomicLong contended = new AtomicLong(), leaseLost = new AtomicLong();
    /** how long a claim on an event id lives without being renewed; renewed while the handler runs (see {@link #idempotencyLease}) */
    private volatile long leaseMillis = 30_000;
    /** how long publish() waits for the broker (see {@link #publishTimeout}) */
    private volatile long publishTimeoutMillis = 5_000;
    private final java.util.concurrent.ScheduledExecutorService renewals = java.util.concurrent.Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "pso-dispatch-lease");
        t.setDaemon(true);
        return t;
    });
    private final Trust trust;
    private volatile String state = "new";
    private volatile DispatchTracing tracing = DispatchTracing.NONE;

    public DispatchRuntime(Settings settings, DispatchAdapter adapter, Events.Registry registry, IdempotencyStore idem, ObjectMapper mapper) {
        this(settings, adapter, registry, idem, mapper, Trust.OFF);
    }

    /** @param trust publisher authentication (see {@link Trust}); {@link Trust#OFF} is exactly the behaviour of the constructor above */
    public DispatchRuntime(Settings settings, DispatchAdapter adapter, Events.Registry registry, IdempotencyStore idem, ObjectMapper mapper, Trust trust) {
        this.trust = (trust == null ? Trust.OFF : trust).withOwnSource(settings.source());
        this.settings = settings;
        this.adapter = adapter;
        this.registry = registry;
        this.idem = idem != null ? idem : new IdempotencyStore.Memory();
        this.mapper = mapper;
    }

    public Settings settings() {
        return settings;
    }

    public DispatchAdapter adapter() {
        return adapter;
    }

    public Events.Registry registry() {
        return registry;
    }

    public Trust trust() {
        return trust;
    }

    /** Sets the W3C Trace Context integration (see {@link DispatchTracing}); {@link DispatchTracing#NONE} by default. */
    public DispatchRuntime tracing(DispatchTracing tracing) {
        this.tracing = tracing == null ? DispatchTracing.NONE : tracing;
        return this;
    }

    public DispatchTracing tracing() {
        return tracing;
    }

    /** Opens a span; a tracing failure never affects delivery. */
    static DispatchTracing.Scope open(java.util.function.Supplier<DispatchTracing.Scope> s) {
        try {
            DispatchTracing.Scope scope = s.get();
            return scope == null ? DispatchTracing.NO_SCOPE : scope;
        } catch (RuntimeException | LinkageError e) {
            return DispatchTracing.NO_SCOPE;
        }
    }

    static void close(DispatchTracing.Scope scope, Throwable error) {
        try {
            if (error != null) {
                scope.error(error);
            }
            scope.close();
        } catch (RuntimeException | LinkageError e) {
            // tracing never changes delivery
        }
    }

    private Envelope.Trace currentTrace() {
        try {
            Envelope.Trace t = tracing.current();
            return t == null ? null : Envelope.Trace.of(t.traceparent(), t.tracestate());
        } catch (RuntimeException | LinkageError e) {
            return null;
        }
    }

    /** Messages refused because their publisher could not be authenticated (dead-lettered, never handled). */
    public long untrusted() {
        return untrusted.get();
    }

    /** Messages handled without an authenticated publisher (permissive mode): must stay at zero before switching to required. */
    public long unverified() {
        return unverified.get();
    }

    /** Deliveries given back to the broker because another consumer was still processing the same event id. */
    public long contended() {
        return contended.get();
    }

    /** Handlers that finished after their claim had expired and been taken by another consumer (the handler may have run twice). */
    public long leaseLost() {
        return leaseLost.get();
    }

    /**
     * Sets how long a claim of a consumer that died blocks the others (default 30 s). It is not a limit on handler duration: the
     * runtime renews the claim while the handler runs.
     */
    public DispatchRuntime idempotencyLease(java.time.Duration lease) {
        if (lease == null || lease.toMillis() < 50 || lease.toMillis() > 3_600_000) {
            throw new DispatchException("PSO_DISPATCH_LEASE", "the idempotency lease must be between 50 ms and 1 h");
        }
        this.leaseMillis = lease.toMillis();
        return this;
    }

    /**
     * Sets how long {@link #publish} waits for the broker (default 5 s) when the publication names no limit of its own. Zero leaves it to
     * the transport, which waits 30 s. The outbox and dead letters are not affected: nobody waits for them.
     */
    public DispatchRuntime publishTimeout(java.time.Duration limit) {
        if (limit == null || !limit.isZero() && (limit.compareTo(java.time.Duration.ofMillis(100)) < 0 || limit.compareTo(java.time.Duration.ofMinutes(10)) > 0)) {
            throw new DispatchException("PSO_DISPATCH_PUBLISH_TIMEOUT", "publish-timeout must be 0s (the limit of the transport) or between 100ms and 10m");
        }
        this.publishTimeoutMillis = limit.toMillis();
        return this;
    }

    /**
     * The transport headers of a message this service publishes on {@code channel} with exactly these bytes: its signature when a
     * signing key is configured, nothing otherwise. Used by publish() and by the transactional outbox relay.
     */
    public Map<String, String> signatureHeaders(String channel, byte[] body) {
        return trust.headersFor(channel, body);
    }

    /** Registers a consumer for a declared event. Must happen before start(). */
    public void register(String type, String group, int concurrency, Handler handler) {
        if (!state.equals("new")) {
            throw new DispatchException("PSO_DISPATCH_STATE", "consumers must be registered before start()");
        }
        if (registry.get(type) == null) {
            throw new DispatchException("PSO_DISPATCH_CONSUMER", "\"" + type + "\" is not a declared event (dispatch/*.events.json)");
        }
        handlers.add(new Reg(type, group == null || group.isBlank() ? settings.source() : group, concurrency > 0 ? concurrency : settings.concurrency(), handler));
    }

    public synchronized void start() {
        if (!state.equals("new")) {
            return;
        }
        if (settings.delayedRetry() && !adapter.delayedRetry()) {
            throw new DispatchException("PSO_DISPATCH_RETRY_MODE", "retry mode \"delayed\" is not supported by the \"" + adapter.capabilities().provider()
                + "\" transport (it cannot schedule a broker-side redelivery): use retry mode \"inline\"");
        }
        List<Long> tiers = settings.delayedRetry() ? settings.retryTiers() : List.of();
        adapter.connect();
        Map<String, List<Reg>> groups = new LinkedHashMap<>();
        for (Reg h : handlers) {
            groups.computeIfAbsent(registry.get(h.type()).channel() + "\u0000" + h.group(), k -> new ArrayList<>()).add(h);
        }
        for (Map.Entry<String, List<Reg>> g : groups.entrySet()) {
            String[] parts = g.getKey().split("\u0000");
            int conc = g.getValue().stream().mapToInt(Reg::concurrency).max().orElse(1);
            handles.add(adapter.subscribe(new Subscription(parts[0], parts[1], conc, settings.batchSize(), d -> process(d, parts[1], g.getValue()), tiers)));
        }
        state = "started";
    }

    public synchronized void stop() {
        if (state.equals("stopped")) {
            return;
        }
        state = "stopped";
        for (SubscriptionHandle h : handles) {
            h.stop(settings.shutdownTimeoutMillis());
        }
        adapter.close();
    }

    /** A validated, ready-to-send event: contract checks done, envelope built. Used by publish() and by the transactional outbox. */
    public record Prepared(Envelope envelope, String channel, String key) {
    }

    /** Applies every publish-time rule (declared, publishable, schema, size) without sending anything. */
    public Prepared prepare(String type, Object payload, PublishInput in) {
        Events.Decl decl = registry.get(type);
        if (decl == null) {
            throw new DispatchException("PSO_DISPATCH_UNKNOWN_EVENT", "event \"" + type + "\" is not declared (dispatch/*.events.json): declare it before publishing");
        }
        if (!decl.publish()) {
            throw new DispatchException("PSO_DISPATCH_NOT_PUBLISHER", "event \"" + type + "\" is declared as consume-only in this service");
        }
        JsonNode tree = payload instanceof JsonNode n ? n : mapper.valueToTree(payload);
        if (decl.schema() != null) {
            List<String> bad = Schemas.validate(decl.schema(), tree, "$");
            if (!bad.isEmpty()) {
                throw new DispatchException("PSO_DISPATCH_SCHEMA", "payload of \"" + type + "\" violates its schema: " + String.join("; ", bad.subList(0, Math.min(5, bad.size()))));
            }
        }
        String key = in.key();
        if (key == null && decl.key() != null) {
            JsonNode cur = tree;
            for (String part : decl.key().split("\\.")) {
                cur = cur == null ? null : cur.get(part);
            }
            key = cur == null || cur.isNull() ? null : cur.asText();
        }
        // the context of the current span (the producer span of publish(), or the caller's span for the outbox): consumers continue it
        Envelope env = Envelope.create(type, decl.version(), settings.source(), tree, in.correlationId(), in.causationId(), currentTrace(), in.id());
        if (env.bytes().length > settings.maxMessageBytes()) {
            throw new DispatchException("PSO_DISPATCH_ENVELOPE_TOO_LARGE", "event \"" + type + "\" exceeds " + settings.maxMessageBytes() + " bytes");
        }
        return new Prepared(env, decl.channel(), key);
    }

    @Override
    public PublishResult publish(String type, Object payload, PublishInput in) {
        Events.Decl decl = registry.get(type);
        DispatchTracing.Scope span = open(() -> tracing.producer(type, decl == null ? "unknown" : decl.channel()));
        RuntimeException error = null;
        try {
            Prepared p = prepare(type, payload, in); // inside the producer span: the envelope carries its context
            try {
                PublishResult r = adapter.publish(p.channel(), p.envelope(), new PublishOptions(p.key(), in.timeoutMillis() > 0 ? in.timeoutMillis() : publishTimeoutMillis, signatureHeaders(p.channel(), p.envelope().bytes())));
                published.incrementAndGet();
                return r;
            } catch (DispatchException e) {
                publishFailed.incrementAndGet();
                throw e;
            } catch (RuntimeException e) {
                publishFailed.incrementAndGet();
                throw new DispatchException("PSO_DISPATCH_PUBLISH_FAILED", "publishing \"" + type + "\" failed (" + e.getClass().getSimpleName() + ")", e);
            }
        } catch (RuntimeException e) {
            error = e;
            throw e;
        } finally {
            close(span, error);
        }
    }

    private void process(Delivery d, String group, List<Reg> hs) {
        Envelope env;
        try {
            env = Envelope.parse(d.body(), settings.maxMessageBytes());
        } catch (DispatchException e) {
            poison.incrementAndGet();
            deadLetter(d, group, 0, e.code());
            return;
        }
        List<Reg> mine = new ArrayList<>();
        for (Reg h : hs) {
            if (h.type().equals(env.type())) {
                mine.add(h);
            }
        }
        if (mine.isEmpty()) {
            d.ack(); // another consumer of the same channel handles this type
            return;
        }
        Events.Decl decl = registry.get(env.type());
        if (env.version() != decl.version() && !decl.accepts().contains(env.version())) {
            poison.incrementAndGet();
            deadLetter(d, group, 0, "PSO_DISPATCH_UNSUPPORTED_VERSION");
            return;
        }
        if (env.version() == decl.version() && decl.schema() != null && !Schemas.validate(decl.schema(), env.payload(), "$").isEmpty()) {
            poison.incrementAndGet();
            deadLetter(d, group, 0, "PSO_DISPATCH_SCHEMA");
            return;
        }
        // who published this? env.source() is only a claim; with trust enabled it must be backed by a signature of that service's key
        String verifiedSource = null;
        if (trust.mode() != Trust.Mode.OFF) {
            // ownership before authenticity: a message whose envelope names a service that does not publish this event type is refused
            // even when that service's signature is valid (a trusted service, or a leaked key of this one, must not speak for another)
            if (!Trust.producerAllowed(settings.source(), decl, env.source())) {
                untrusted.incrementAndGet();
                poison.incrementAndGet();
                LOG.warn("message refused: the claimed publisher does not publish this event: event={} id={} claimedSource={} publisher={} channel={}", env.type(), env.id(), env.source(), decl.from(), d.channel());
                deadLetter(d, group, 0, "PSO_DISPATCH_UNTRUSTED:not-producer");
                return;
            }
            Trust.Verdict verdict = trust.verify(d.channel(), d.body(), d.headers() == null ? null : d.headers().get(Trust.HEADER), env.source());
            if (verdict == Trust.Verdict.VERIFIED) {
                verifiedSource = env.source();
            } else if (trust.mode() == Trust.Mode.REQUIRED || verdict == Trust.Verdict.INVALID) {
                untrusted.incrementAndGet();
                poison.incrementAndGet();
                LOG.warn("message refused: the publisher is not authenticated: event={} id={} claimedSource={} reason={} channel={}", env.type(), env.id(), env.source(), verdict.wire(), d.channel());
                deadLetter(d, group, 0, "PSO_DISPATCH_UNTRUSTED:" + verdict.wire()); // never handled, never retried: retrying cannot make it authentic
                return;
            } else {
                unverified.incrementAndGet();
            }
        }
        String key = group + ":" + env.id();
        // one consumer at a time per (group, event id): the id is claimed atomically BEFORE the handler runs. A store failure is not
        // "unseen": the message is not handled and goes back to the broker
        String owner = UUID.randomUUID().toString();
        IdempotencyStore.Claim claim;
        try {
            claim = acquire(key, owner);
        } catch (RuntimeException e) {
            LOG.error("idempotency store unavailable; the message is not handled and stays with the broker: event={} id={} error={}", env.type(), env.id(), e.getClass().getSimpleName());
            try {
                Thread.sleep(250); // no hot redelivery loop while the store is down
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
            }
            d.nack();
            return;
        }
        if (claim == IdempotencyStore.Claim.DONE) {
            duplicates.incrementAndGet();
            d.ack();
            return;
        }
        if (claim == IdempotencyStore.Claim.BUSY) {
            contended.incrementAndGet();
            d.nack(); // the other consumer is still running: redelivered later, then a duplicate or claimable
            return;
        }
        java.util.concurrent.atomic.AtomicBoolean lost = new java.util.concurrent.atomic.AtomicBoolean();
        long lease = leaseMillis;
        java.util.concurrent.ScheduledFuture<?> renewal = renewals.scheduleAtFixedRate(() -> {
            try {
                if (!idem.renew(key, owner, lease) && lost.compareAndSet(false, true)) {
                    LOG.warn("the claim on an event id expired while its handler was still running; another consumer may run it too: key={}", key);
                }
            } catch (RuntimeException e) {
                // the store is unreachable: the next renewal tries again; if the lease runs out, complete() reports it
            }
        }, Math.max(5, lease / 3), Math.max(5, lease / 3), java.util.concurrent.TimeUnit.MILLISECONDS);
        try {
            int max = settings.retryEnabled() ? settings.maxAttempts() : 1;
            // a scheduled redelivery (delayed mode) carries its attempt number; any other delivery starts at attempt 1
            int first = DelayedRetry.attempt(d.headers(), group, max);
            int attempt = first - 1;
            long delay = settings.initialDelayMillis();
            for (int i = 1; i < first; i++) {
                delay = Math.min(settings.maxDelayMillis(), Math.round(delay * settings.multiplier()));
            }
            String last = "error";
            long started = System.currentTimeMillis();
            while (attempt < max && !state.equals("stopped")) {
                attempt++;
                boolean ok = false;
                final int n = attempt;
                DispatchTracing.Scope span = open(() -> tracing.consumer(env, d.channel(), group, n)); // child of the publisher's span
                Exception error = null;
                try {
                    for (Reg h : mine) {
                        h.handler().handle(env.payload(), new ConsumeContext(env, attempt, group, verifiedSource));
                    }
                    ok = true;
                } catch (Exception e) {
                    error = e;
                } finally {
                    close(span, error); // the span covers the handler only, not the backoff that follows a failure
                }
                if (error != null) {
                    Exception e = error;
                    last = e.getClass().getSimpleName();
                    failed.incrementAndGet();
                    LOG.warn("consumer failed: event={} id={} attempt={} error={}", env.type(), env.id(), attempt, last);
                    if (attempt < max && settings.delayedRetry()) {
                        if (state.equals("stopped")) {
                            break; // shutting down: given back below, the transport redelivers the same attempt
                        }
                        giveBack(key, owner); // the redelivery must be able to claim the id again
                        retried.incrementAndGet();
                        long wait = settings.delayFor(attempt);
                        try {
                            d.retryLater(wait, DelayedRetry.retryHeaders(d.headers(), d.channel(), group, attempt + 1, System.currentTimeMillis(), wait));
                        } catch (RuntimeException se) {
                            LOG.error("the delayed redelivery could not be scheduled; the message is given back to the transport: event={} id={} attempt={} error={}", env.type(), env.id(), attempt,
                                se.getClass().getSimpleName());
                            d.nack();
                        }
                        return;
                    }
                    if (attempt < max) {
                        retried.incrementAndGet(); // inline: the backoff of every earlier version (retry.delays is for the delayed mode)
                        try {
                            Thread.sleep(delay);
                        } catch (InterruptedException ie) {
                            Thread.currentThread().interrupt();
                            giveBack(key, owner);
                            d.nack();
                            return;
                        }
                        delay = Math.min(settings.maxDelayMillis(), Math.round(delay * settings.multiplier()));
                    }
                }
                if (ok) {
                    long ms = System.currentTimeMillis() - started;
                    consumed.incrementAndGet();
                    pCount.incrementAndGet();
                    pTotal.addAndGet(ms);
                    pMax.accumulateAndGet(ms, Math::max);
                    renewal.cancel(false);
                    finish(key, owner, lost.get(), env);
                    d.ack(); // acknowledged only AFTER the handler succeeded
                    return;
                }
            }
            giveBack(key, owner); // not processed: the id must be claimable again (by a redelivery or a replayed dead letter)
            if (state.equals("stopped") && attempt < max) {
                d.nack(); // shutting down mid-retry: let the transport redeliver
                return;
            }
            deadLetter(d, group, attempt, "handler-failed:" + last);
        } finally {
            renewal.cancel(false);
        }
    }

    /**
     * Claims the event id. While another consumer holds a live lease this waits (bounded by one lease period, because a holder that
     * died stops renewing) and then answers BUSY.
     */
    private IdempotencyStore.Claim acquire(String key, String owner) {
        long lease = leaseMillis;
        long deadline = System.currentTimeMillis() + lease + 1000;
        while (true) {
            IdempotencyStore.Claim c = idem.claim(key, owner, lease);
            if (c != IdempotencyStore.Claim.BUSY || state.equals("stopped") || System.currentTimeMillis() >= deadline) {
                return c;
            }
            try {
                Thread.sleep(Math.min(200, Math.max(10, lease / 10)));
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
                return IdempotencyStore.Claim.BUSY;
            }
        }
    }

    /** Turns the claim into a completion record. The handler already ran: a record that cannot be written is reported, never hidden. */
    private void finish(String key, String owner, boolean lost, Envelope env) {
        for (int i = 0; ; i++) {
            try {
                if (!idem.complete(key, owner, settings.idempotencyTtlMillis()) || lost) {
                    leaseLost.incrementAndGet();
                    LOG.warn("an event was handled after its claim had expired: another consumer may have handled it as well (raise the idempotency lease or make the handler idempotent): event={} id={}", env.type(), env.id());
                }
                return;
            } catch (RuntimeException e) {
                if (i >= 2) {
                    LOG.error("the event was handled but its completion could not be recorded: a later redelivery will run the handler again: event={} id={} error={}", env.type(), env.id(), e.getClass().getSimpleName());
                    return;
                }
                try {
                    Thread.sleep(100L * (i + 1));
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    return;
                }
            }
        }
    }

    private void giveBack(String key, String owner) {
        try {
            idem.release(key, owner);
        } catch (RuntimeException e) {
            // the lease expires on its own
        }
    }

    /** Writes the message to {@code <channel>.dlq} and only then acknowledges it. If that fails the message stays unacknowledged. */
    private void deadLetter(Delivery d, String group, int attempts, String reason) {
        if (!settings.deadLetterEnabled()) {
            dropped.incrementAndGet();
            LOG.error("message dropped (dead-letter disabled): channel={} reason={}", d.channel(), reason);
            d.ack();
            return;
        }
        try {
            adapter.publishRaw(d.channel() + ".dlq", d.body(), new PublishOptions(null, 0, Map.of(
                "x-pso-reason", reason.length() > 200 ? reason.substring(0, 200) : reason, "x-pso-attempts", String.valueOf(attempts), "x-pso-group", group,
                "x-pso-original-channel", d.channel(), "x-pso-dead-letter-id", UUID.randomUUID().toString())));
        } catch (RuntimeException e) {
            LOG.error("dead-letter publish failed; the message stays unacknowledged: channel={} error={}", d.channel(), e.getClass().getSimpleName());
            d.nack();
            return;
        }
        deadLettered.incrementAndGet();
        d.ack();
    }

    @Override
    public Health health() {
        return adapter.health();
    }

    @Override
    public Metrics metrics() {
        return new Metrics(published.get(), publishFailed.get(), consumed.get(), failed.get(), retried.get(), deadLettered.get(), dropped.get(), duplicates.get(), poison.get(), pCount.get(), pTotal.get(), pMax.get());
    }

    /**
     * The (channel, consumer group) pairs this runtime consumes, without duplicates, in registration order: what backlog sampling
     * ({@link BacklogSampler}) asks the broker about. Complete once {@link #start()} ran (consumers register before start).
     */
    public synchronized List<BacklogSampler.Target> consumerGroups() {
        java.util.Set<BacklogSampler.Target> out = new java.util.LinkedHashSet<>();
        for (Reg h : handlers) {
            Events.Decl d = registry.get(h.type());
            if (d != null) {
                out.add(new BacklogSampler.Target(d.channel(), h.group()));
            }
        }
        return List.copyOf(out);
    }
}
