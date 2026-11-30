package com.pso.spring.observability;

import com.pso.dispatch.DispatchTracing;
import com.pso.dispatch.Envelope;
import io.micrometer.tracing.Span;
import io.micrometer.tracing.Tracer;
import io.micrometer.tracing.propagation.Propagator;
import java.util.HashMap;
import java.util.Map;

/**
 * {@link DispatchTracing} on Micrometer Tracing (the OpenTelemetry bridge Spring Boot configures): the W3C {@code traceparent} and
 * {@code tracestate} of the envelope's {@code trace} field are written and read with Boot's own propagator, so Spring producers and
 * consumers join the same traces as the Node, .NET, PHP and Python runtimes. Span names and attributes are the ones the other PSO
 * runtimes use. While a span is open it is the current span: the trace id appears in the logs and outgoing HTTP calls continue it.
 */
public final class MicrometerDispatchTracing implements DispatchTracing {

    private final Tracer tracer;
    private final Propagator propagator;

    public MicrometerDispatchTracing(Tracer tracer, Propagator propagator) {
        this.tracer = tracer;
        this.propagator = propagator;
    }

    @Override
    public Envelope.Trace current() {
        Span span = tracer.currentSpan();
        if (span == null) {
            return null;
        }
        Map<String, String> carrier = new HashMap<>();
        propagator.inject(span.context(), carrier, Map::put);
        return Envelope.Trace.of(carrier.get("traceparent"), carrier.get("tracestate"));
    }

    @Override
    public Scope producer(String type, String channel) {
        Span.Builder b = tracer.spanBuilder();
        Span parent = tracer.currentSpan();
        if (parent != null) {
            b.setParent(parent.context());
        } else {
            b.setNoParent();
        }
        return open(b.name(channel + " publish").kind(Span.Kind.PRODUCER)
            .tag("messaging.system", "pso-dispatch").tag("messaging.operation.type", "publish").tag("messaging.destination.name", channel).tag("pso.event.type", type));
    }

    @Override
    public Scope relay(Envelope envelope, String channel) {
        return open(childOf(envelope).name(channel + " publish").kind(Span.Kind.PRODUCER)
            .tag("messaging.system", "pso-dispatch").tag("messaging.operation.type", "publish").tag("messaging.destination.name", channel)
            .tag("messaging.message.id", envelope.id()).tag("pso.event.type", envelope.type()).tag("pso.outbox", "true"));
    }

    @Override
    public Scope consumer(Envelope envelope, String channel, String group, int attempt) {
        return open(childOf(envelope).name(channel + " process").kind(Span.Kind.CONSUMER)
            .tag("messaging.system", "pso-dispatch").tag("messaging.operation.type", "process").tag("messaging.destination.name", channel)
            .tag("messaging.consumer.group.name", group).tag("messaging.message.id", envelope.id()).tag("pso.event.type", envelope.type())
            .tag("pso.dispatch.attempt", String.valueOf(attempt)));
    }

    /** A span continuing the envelope's context, or the root of a new trace when the message carries none (older publishers). */
    private Span.Builder childOf(Envelope envelope) {
        Envelope.Trace t = envelope.trace();
        if (t == null) {
            return tracer.spanBuilder().setNoParent();
        }
        Map<String, String> carrier = new HashMap<>();
        carrier.put("traceparent", t.traceparent());
        if (t.tracestate() != null) {
            carrier.put("tracestate", t.tracestate());
        }
        return propagator.extract(carrier, Map::get);
    }

    private Scope open(Span.Builder builder) {
        Span span = builder.start();
        Tracer.SpanInScope inScope = tracer.withSpan(span);
        return new Scope() {
            @Override
            public void error(Throwable t) {
                // the exception TYPE only: messages of handler exceptions may contain payload data
                span.tag("error.type", t.getClass().getName());
                span.error(new SpanError(t.getClass().getSimpleName()));
            }

            @Override
            public void close() {
                try {
                    inScope.close();
                } finally {
                    span.end();
                }
            }
        };
    }

    private static final class SpanError extends RuntimeException {
        SpanError(String type) {
            super(type, null, false, false);
        }
    }
}
