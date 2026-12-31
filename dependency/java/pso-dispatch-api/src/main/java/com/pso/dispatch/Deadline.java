package com.pso.dispatch;

import java.util.concurrent.TimeUnit;

/** One time budget for all the steps of a publication: every step waits for what the ones before it left. */
public final class Deadline {

    /** What a transport waits when the caller gives no limit ({@code timeoutMillis} 0). */
    public static final long TRANSPORT_DEFAULT_MILLIS = 30_000;

    private final long limitMillis;
    private final long end;

    private Deadline(long limitMillis) {
        this.limitMillis = limitMillis;
        this.end = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(limitMillis);
    }

    public static Deadline of(DispatchAdapter.PublishOptions options) {
        return new Deadline(options.timeoutMillis() > 0 ? options.timeoutMillis() : TRANSPORT_DEFAULT_MILLIS);
    }

    /** Milliseconds left, never negative. */
    public long left() {
        return Math.max(0, TimeUnit.NANOSECONDS.toMillis(end - System.nanoTime()));
    }

    public boolean expired() {
        return end - System.nanoTime() <= 0;
    }

    /** For messages: "the broker did not answer within 5000 ms". */
    public String reason() {
        return "the broker did not answer within " + limitMillis + " ms";
    }
}
