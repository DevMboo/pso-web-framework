package com.pso.spring.http;

import com.pso.spring.autoconfigure.PsoProperties;
import java.util.function.LongSupplier;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The circuit breaker of one remote service, with the semantics every PSO runtime shares (orchestrator, Spring, .NET, Laravel, Python):
 * <ul>
 *   <li>closed: consecutive failures are counted (a connection failure, timeout, TLS failure or 5xx answer); a success resets the count;
 *       {@code failure-threshold} failures open the circuit;</li>
 *   <li>open: {@link #acquire()} refuses every call for {@code open-duration}: the caller fails at once, without network I/O;</li>
 *   <li>half-open: after that time at most {@code half-open-probes} calls go through at once; that many successes close the circuit,
 *       a failure opens it again for another {@code open-duration}.</li>
 * </ul>
 * Transitions happen when calls arrive (no timers). The state belongs to this process. Thread-safe.
 */
public final class PsoCircuitBreaker {

    private static final Logger log = LoggerFactory.getLogger(PsoCircuitBreaker.class);

    public enum State { CLOSED, OPEN, HALF_OPEN }

    /** A point-in-time view: the state, the current run of consecutive failures and how often the circuit opened. */
    public record Snapshot(State state, int consecutiveFailures, long opens) {
        /** 0 closed, 1 half-open, 2 open (the value of the pso.http.client.circuit.state gauge) */
        public int level() { return state == State.CLOSED ? 0 : state == State.HALF_OPEN ? 1 : 2; }
    }

    /** Permission for one attempt: give it back with {@link #record(Permit, boolean)} or {@link #release(Permit)}. */
    public record Permit(boolean probe, long epoch) { }

    private final String service;
    private final int threshold;
    private final long openMillis;
    private final int probes;
    private final LongSupplier clock;
    private State state = State.CLOSED;
    private int failures;
    private long openedAt;
    private int probesInFlight;
    private int probeSuccesses;
    private long epoch;
    private long opens;

    public PsoCircuitBreaker(String service, PsoProperties.CircuitBreaker cfg) {
        this(service, cfg.getFailureThreshold(), cfg.getOpenDuration().toMillis(), cfg.getHalfOpenProbes(), System::currentTimeMillis);
    }

    PsoCircuitBreaker(String service, int threshold, long openMillis, int probes, LongSupplier clock) {
        this.service = service;
        this.threshold = threshold;
        this.openMillis = openMillis;
        this.probes = probes;
        this.clock = clock;
    }

    /** @return a permit, or null when the circuit refuses the call (see {@link #millisUntilProbe()}) */
    public synchronized Permit acquire() {
        if (state == State.OPEN) {
            if (clock.getAsLong() - openedAt < openMillis) {
                return null;
            }
            transition(State.HALF_OPEN);
        }
        if (state == State.HALF_OPEN) {
            if (probesInFlight >= probes) {
                return null;
            }
            probesInFlight++;
            return new Permit(true, epoch);
        }
        return new Permit(false, epoch);
    }

    /** Milliseconds until the circuit lets a probe through (1000 when the probes of a half-open circuit are all in flight). */
    public synchronized long millisUntilProbe() {
        return state == State.OPEN ? Math.max(0, openedAt + openMillis - clock.getAsLong()) : 1000;
    }

    /** The outcome of an attempt: failure = no answer (connection, timeout, TLS) or a 5xx answer. */
    public synchronized void record(Permit permit, boolean failure) {
        if (permit.epoch() != epoch) {
            return; // the attempt started in an earlier state: it says nothing about this one
        }
        if (permit.probe()) {
            probesInFlight = Math.max(0, probesInFlight - 1);
        }
        if (state == State.HALF_OPEN) {
            if (failure) {
                failures++;
                open();
            } else if (++probeSuccesses >= probes) {
                failures = 0;
                transition(State.CLOSED);
            }
            return;
        }
        if (!failure) {
            failures = 0;
        } else if (++failures >= threshold) {
            open();
        }
    }

    /** Gives a permit back without an outcome (nothing was sent, or the call was cancelled). */
    public synchronized void release(Permit permit) {
        if (permit.probe() && permit.epoch() == epoch) {
            probesInFlight = Math.max(0, probesInFlight - 1);
        }
    }

    public synchronized Snapshot snapshot() {
        State s = state == State.OPEN && clock.getAsLong() - openedAt >= openMillis ? State.HALF_OPEN : state;
        return new Snapshot(s, failures, opens);
    }

    private void open() {
        openedAt = clock.getAsLong();
        opens++;
        transition(State.OPEN);
    }

    private void transition(State to) {
        state = to;
        epoch++;
        probesInFlight = 0;
        probeSuccesses = 0;
        if (to == State.OPEN) {
            log.warn("circuit of \"{}\" opened after {} consecutive failures: calls fail fast for {} ms", service, failures, openMillis);
        } else {
            log.info("circuit of \"{}\" is {}", service, to == State.CLOSED ? "closed" : "half-open: probing");
        }
    }
}
