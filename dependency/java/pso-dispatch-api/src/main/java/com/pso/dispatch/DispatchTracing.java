package com.pso.dispatch;

/**
 * W3C Trace Context through Dispatch, without a dependency on any tracing library (the Spring implementation lives in
 * {@code pso-observability-starter}). The context travels in the envelope's optional {@code trace} field, the same field and format the
 * Node, .NET, PHP and Python runtimes read and write, so a trace continues across every runtime:
 *
 * <ul>
 *   <li>publish: a PRODUCER span {@code "<channel> publish"}; the envelope carries that span's {@code traceparent};</li>
 *   <li>transactional outbox: the stored envelope carries the context of the code that stored it (the request); the relay publishes
 *       it inside a PRODUCER span child of that context. The stored bytes are never changed, so signatures stay valid;</li>
 *   <li>consume: one CONSUMER span {@code "<channel> process"} per attempt, child of the envelope's context (a new trace when the
 *       message carries none, as messages of older publishers do).</li>
 * </ul>
 *
 * A tracing failure never changes delivery: implementations must not throw, and the runtime ignores what they throw anyway.
 */
public interface DispatchTracing {

    /** An open span, current on this thread until closed. */
    interface Scope extends AutoCloseable {
        /** Marks the span as failed (the exception's type only: messages may contain data). */
        void error(Throwable t);

        @Override
        void close();
    }

    /** The context of the span current on this thread, as the envelope stores it; {@code null} when there is none. */
    Envelope.Trace current();

    /** Opens the span of a direct publication. While it is open, {@link #current()} is this span. */
    Scope producer(String type, String channel);

    /** Opens the span of the outbox relay sending a stored envelope: child of the envelope's trace. */
    Scope relay(Envelope envelope, String channel);

    /** Opens the span of one delivery attempt: child of the envelope's trace, current while the handler runs. */
    Scope consumer(Envelope envelope, String channel, String group, int attempt);

    Scope NO_SCOPE = new Scope() {
        @Override
        public void error(Throwable t) {
        }

        @Override
        public void close() {
        }
    };

    /** No tracing (no tracing library, or the observability starter is not installed): envelopes carry no trace. */
    DispatchTracing NONE = new DispatchTracing() {
        @Override
        public Envelope.Trace current() {
            return null;
        }

        @Override
        public Scope producer(String type, String channel) {
            return NO_SCOPE;
        }

        @Override
        public Scope relay(Envelope envelope, String channel) {
            return NO_SCOPE;
        }

        @Override
        public Scope consumer(Envelope envelope, String channel, String group, int attempt) {
            return NO_SCOPE;
        }
    };
}
