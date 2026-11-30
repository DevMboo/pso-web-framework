package com.pso.it.dispatch;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.pso.dispatch.DispatchRuntime;
import com.pso.dispatch.DispatchTracing;
import com.pso.dispatch.Envelope;
import com.pso.dispatch.Events;
import com.pso.dispatch.Trust;
import com.pso.dispatch.test.MemoryAdapter;
import com.pso.spring.autoconfigure.dispatch.Outbox;
import com.pso.spring.observability.MicrometerDispatchTracing;
import io.micrometer.tracing.Span;
import io.micrometer.tracing.Tracer;
import io.micrometer.tracing.otel.bridge.OtelCurrentTraceContext;
import io.micrometer.tracing.otel.bridge.OtelPropagator;
import io.micrometer.tracing.otel.bridge.OtelTracer;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.api.trace.propagation.W3CTraceContextPropagator;
import io.opentelemetry.context.propagation.ContextPropagators;
import io.opentelemetry.sdk.common.CompletableResultCode;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.data.SpanData;
import io.opentelemetry.sdk.trace.export.SimpleSpanProcessor;
import io.opentelemetry.sdk.trace.export.SpanExporter;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import javax.sql.DataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * W3C Trace Context through Spring Dispatch on the REAL OpenTelemetry SDK behind Micrometer Tracing (what pso-observability-starter
 * configures): producer, consumer and outbox relay spans, the envelope's trace field, continuation of a trace started by another
 * runtime, and that signatures, retries and messages without a trace keep working.
 */
class DispatchTracingTests {

    static final ObjectMapper M = new ObjectMapper();
    static final String KEY = "orders-signing-key-0123456789abcdef0123456789";

    final List<SpanData> spans = new CopyOnWriteArrayList<>();
    SdkTracerProvider provider;
    Tracer tracer;
    MicrometerDispatchTracing tracing;
    MemoryAdapter adapter;
    Events.Registry registry;

    @BeforeEach
    void setUp() throws Exception {
        SpanExporter exporter = new SpanExporter() {
            @Override
            public CompletableResultCode export(Collection<SpanData> batch) {
                spans.addAll(batch);
                return CompletableResultCode.ofSuccess();
            }

            @Override
            public CompletableResultCode flush() {
                return CompletableResultCode.ofSuccess();
            }

            @Override
            public CompletableResultCode shutdown() {
                return CompletableResultCode.ofSuccess();
            }
        };
        provider = SdkTracerProvider.builder().addSpanProcessor(SimpleSpanProcessor.create(exporter)).build();
        io.opentelemetry.api.trace.Tracer otel = provider.get("pso-test");
        tracer = new OtelTracer(otel, new OtelCurrentTraceContext(), event -> { });
        tracing = new MicrometerDispatchTracing(tracer, new OtelPropagator(ContextPropagators.create(W3CTraceContextPropagator.getInstance()), otel));
        registry = new Events.Registry();
        registry.add(new Events.Decl("orders.created", 1, "orders.events", M.readTree("{\"type\":\"object\",\"required\":[\"orderId\"],\"properties\":{\"orderId\":{\"type\":\"string\"}}}"),
            "full", null, true, "orderId"));
        adapter = new MemoryAdapter();
    }

    @AfterEach
    void tearDown() {
        provider.close();
    }

    DispatchRuntime runtime(Trust trust, DispatchTracing t) {
        DispatchRuntime.Settings s = new DispatchRuntime.Settings("orders-service", 1, 10, true, 3, 10, 50, 2.0, true, Envelope.MAX_BYTES, 60_000, 2_000);
        return new DispatchRuntime(s, adapter, registry, null, M, trust).tracing(t);
    }

    static void await(BooleanSupplier c) throws InterruptedException {
        long end = System.currentTimeMillis() + 5_000;
        while (!c.getAsBoolean()) {
            if (System.currentTimeMillis() > end) {
                throw new AssertionError("timed out");
            }
            Thread.sleep(10);
        }
    }

    SpanData span(String name) {
        return spans.stream().filter(s -> s.getName().equals(name)).findFirst().orElseThrow(() -> new AssertionError("no span " + name + " in " + spans.stream().map(SpanData::getName).toList()));
    }

    /** The trace and span ids the current span had inside the handler, captured as W3C ids. */
    record Seen(String traceId, String spanId, Envelope.Trace trace, String verifiedSource) {
    }

    @Test
    void aPublicationInsideARequestContinuesTheRequestTraceThroughTheConsumer() throws Exception {
        DispatchRuntime rt = runtime(Trust.OFF, tracing);
        AtomicReference<Seen> seen = new AtomicReference<>();
        rt.register("orders.created", "billing", 1, (payload, ctx) -> {
            Span cur = tracer.currentSpan();
            seen.set(new Seen(cur.context().traceId(), cur.context().spanId(), ctx.envelope().trace(), ctx.verifiedSource()));
        });
        rt.start();
        Span request = tracer.nextSpan().name("POST /orders").start();
        try (Tracer.SpanInScope ignored = tracer.withSpan(request)) {
            rt.publish("orders.created", Map.of("orderId", "o-1"));
        } finally {
            request.end();
        }
        await(() -> seen.get() != null && spans.stream().anyMatch(s -> s.getName().equals("orders.events process")));
        rt.stop();

        SpanData producer = span("orders.events publish"), consumer = span("orders.events process");
        String traceId = request.context().traceId();
        assertThat(producer.getKind()).isEqualTo(SpanKind.PRODUCER);
        assertThat(producer.getTraceId()).isEqualTo(traceId);
        assertThat(producer.getParentSpanId()).as("producer is a child of the request span").isEqualTo(request.context().spanId());
        assertThat(producer.getAttributes().asMap().toString()).contains("messaging.system=pso-dispatch", "messaging.destination.name=orders.events", "pso.event.type=orders.created");
        // the envelope carries exactly the producer span's W3C context
        assertThat(seen.get().trace().traceparent()).isEqualTo("00-" + traceId + "-" + producer.getSpanId() + "-01");
        assertThat(consumer.getKind()).isEqualTo(SpanKind.CONSUMER);
        assertThat(consumer.getTraceId()).as("consumer joins the same trace").isEqualTo(traceId);
        assertThat(consumer.getParentSpanId()).as("consumer is a child of the producer").isEqualTo(producer.getSpanId());
        assertThat(consumer.getAttributes().asMap().toString()).contains("messaging.consumer.group.name=billing", "pso.dispatch.attempt=1");
        assertThat(seen.get().traceId()).as("the consumer span is current while the handler runs (logs, outgoing HTTP)").isEqualTo(traceId);
        assertThat(seen.get().spanId()).isEqualTo(consumer.getSpanId());
        // the wire format is the shared contract: the stored bytes parse, and the trace field is the canonical one
        byte[] wire = adapter.messages("orders.events").get(0).body();
        assertThat(Envelope.problems(M.readTree(wire))).isEmpty();
        assertThat(M.readTree(wire).get("trace").get("traceparent").asText()).isEqualTo(seen.get().trace().traceparent());
    }

    @Test
    void aTraceStartedByAnotherRuntimeIsContinued() throws Exception {
        DispatchRuntime rt = runtime(Trust.OFF, tracing);
        AtomicReference<String> seen = new AtomicReference<>();
        rt.register("orders.created", "billing", 1, (payload, ctx) -> seen.set(tracer.currentSpan().context().traceId()));
        rt.start();
        // what the Node, .NET, PHP and Python publishers write: their producer span's traceparent in envelope.trace
        String foreignTrace = "4bf92f3577b34da6a3ce929d0e0e4736", foreignSpan = "00f067aa0ba902b7";
        Envelope e = Envelope.create("orders.created", 1, "gateway", M.readTree("{\"orderId\":\"o-2\"}"), null, null,
            new Envelope.Trace("00-" + foreignTrace + "-" + foreignSpan + "-01", "vendor=abc"), null);
        adapter.publishRaw("orders.events", e.bytes(), new com.pso.dispatch.DispatchAdapter.PublishOptions(null, 0, Map.of()));
        await(() -> seen.get() != null && spans.stream().anyMatch(s -> s.getName().equals("orders.events process")));
        rt.stop();
        SpanData consumer = span("orders.events process");
        assertThat(consumer.getTraceId()).isEqualTo(foreignTrace);
        assertThat(consumer.getParentSpanId()).isEqualTo(foreignSpan);
        assertThat(consumer.getSpanContext().getTraceState().get("vendor")).as("tracestate is propagated").isEqualTo("abc");
        assertThat(seen.get()).isEqualTo(foreignTrace);
    }

    @Test
    void aMessageWithoutTraceStartsANewTraceAndIsHandledAsBefore() throws Exception {
        DispatchRuntime rt = runtime(Trust.OFF, tracing);
        AtomicInteger handled = new AtomicInteger();
        rt.register("orders.created", "billing", 1, (payload, ctx) -> handled.incrementAndGet());
        rt.start();
        Envelope e = Envelope.create("orders.created", 1, "legacy-service", M.readTree("{\"orderId\":\"o-3\"}"), null, null, null, null);
        adapter.publishRaw("orders.events", e.bytes(), new com.pso.dispatch.DispatchAdapter.PublishOptions(null, 0, Map.of()));
        await(() -> handled.get() == 1 && spans.stream().anyMatch(s -> s.getName().equals("orders.events process")));
        rt.stop();
        assertThat(span("orders.events process").getParentSpanContext().isValid()).as("root span of a new trace").isFalse();
    }

    @Test
    void withoutTracingTheEnvelopeHasNoTraceField() throws Exception {
        DispatchRuntime rt = runtime(Trust.OFF, DispatchTracing.NONE);
        rt.start();
        Span request = tracer.nextSpan().name("POST /orders").start();
        try (Tracer.SpanInScope ignored = tracer.withSpan(request)) {
            rt.publish("orders.created", Map.of("orderId", "o-4"));
        } finally {
            request.end();
        }
        rt.stop();
        assertThat(M.readTree(adapter.messages("orders.events").get(0).body()).has("trace")).isFalse();
        assertThat(spans).extracting(SpanData::getName).containsExactly("POST /orders");
    }

    @Test
    void signaturesCoverTheTraceAndAreStillVerified() throws Exception {
        DispatchRuntime rt = runtime(new Trust(Trust.Mode.REQUIRED, KEY, Map.of()), tracing);
        AtomicReference<Seen> seen = new AtomicReference<>();
        rt.register("orders.created", "billing", 1, (payload, ctx) -> seen.set(new Seen(null, null, ctx.envelope().trace(), ctx.verifiedSource())));
        rt.start();
        Span request = tracer.nextSpan().name("POST /orders").start();
        try (Tracer.SpanInScope ignored = tracer.withSpan(request)) {
            rt.publish("orders.created", Map.of("orderId", "o-5"));
        } finally {
            request.end();
        }
        await(() -> seen.get() != null);
        rt.stop();
        assertThat(seen.get().verifiedSource()).isEqualTo("orders-service");
        assertThat(seen.get().trace()).isNotNull();
        MemoryAdapter.Message m = adapter.messages("orders.events").get(0);
        assertThat(m.headers().get(Trust.HEADER)).isEqualTo(Trust.sign(KEY, "orders.events", m.body()));
        assertThat(rt.untrusted()).isZero();
    }

    @Test
    void everyAttemptHasItsOwnSpanAndAFailedAttemptIsMarked() throws Exception {
        DispatchRuntime rt = runtime(Trust.OFF, tracing);
        AtomicInteger calls = new AtomicInteger();
        rt.register("orders.created", "billing", 1, (payload, ctx) -> {
            if (calls.incrementAndGet() == 1) {
                throw new IllegalStateException("card 4111111111111111 declined"); // must not reach the span
            }
        });
        rt.start();
        rt.publish("orders.created", Map.of("orderId", "o-6"));
        await(() -> calls.get() == 2 && spans.stream().filter(s -> s.getName().equals("orders.events process")).count() == 2);
        rt.stop();
        List<SpanData> attempts = spans.stream().filter(s -> s.getName().equals("orders.events process")).toList();
        assertThat(attempts.get(0).getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
        assertThat(attempts.get(0).getAttributes().asMap().toString()).contains("error.type=java.lang.IllegalStateException", "pso.dispatch.attempt=1").doesNotContain("4111");
        assertThat(attempts.get(0).getEvents().toString()).doesNotContain("4111");
        assertThat(attempts.get(1).getStatus().getStatusCode()).isNotEqualTo(StatusCode.ERROR);
        assertThat(attempts.get(1).getAttributes().asMap().toString()).contains("pso.dispatch.attempt=2");
        assertThat(attempts).extracting(SpanData::getTraceId).containsOnly(span("orders.events publish").getTraceId());
        assertThat(rt.metrics().consumed()).isEqualTo(1);
    }

    @Test
    void aTracingFailureNeverChangesDelivery() throws Exception {
        DispatchTracing broken = new DispatchTracing() {
            @Override public Envelope.Trace current() { throw new IllegalStateException("tracer down"); }
            @Override public Scope producer(String type, String channel) { throw new IllegalStateException("tracer down"); }
            @Override public Scope relay(Envelope envelope, String channel) { throw new IllegalStateException("tracer down"); }
            @Override public Scope consumer(Envelope envelope, String channel, String group, int attempt) { throw new IllegalStateException("tracer down"); }
        };
        DispatchRuntime rt = runtime(Trust.OFF, broken);
        AtomicInteger handled = new AtomicInteger();
        rt.register("orders.created", "billing", 1, (payload, ctx) -> handled.incrementAndGet());
        rt.start();
        rt.publish("orders.created", Map.of("orderId", "o-7"));
        await(() -> handled.get() == 1);
        rt.stop();
        assertThat(rt.metrics().published()).isEqualTo(1);
        assertThat(rt.metrics().publishFailed()).isZero();
    }

    /** The transactional outbox against a REAL PostgreSQL (support/scripts/dispatch-brokers.mjs); skipped without it. */
    @Test
    void theOutboxRelayContinuesTheTraceOfTheRequestThatStoredTheEvent() throws Exception {
        String url = System.getenv("PSO_TEST_POSTGRES_URL");
        assumeTrue(url != null, "no real PostgreSQL available (run: node support/scripts/dispatch-brokers.mjs up)");
        DataSource ds = new DriverManagerDataSource(url);
        JdbcTemplate jdbc = new JdbcTemplate(ds);
        TransactionTemplate tx = new TransactionTemplate(new DataSourceTransactionManager(ds));
        jdbc.execute("DROP TABLE IF EXISTS pso_outbox");
        for (String stmt : Outbox.TABLE_SQL.split(";\\s*\\n")) {
            if (!stmt.isBlank()) {
                jdbc.execute(stmt);
            }
        }
        DispatchRuntime rt = runtime(new Trust(Trust.Mode.REQUIRED, KEY, Map.of()), tracing);
        AtomicReference<Seen> seen = new AtomicReference<>();
        rt.register("orders.created", "billing", 1, (payload, ctx) -> seen.set(new Seen(tracer.currentSpan().context().traceId(), null, ctx.envelope().trace(), ctx.verifiedSource())));
        rt.start();
        Outbox outbox = new Outbox(rt, jdbc, tx, new Outbox.Config(10, 3, Duration.ofMillis(50), Duration.ofMillis(10), Duration.ofDays(7)));
        Span request = tracer.nextSpan().name("POST /orders").start();
        try (Tracer.SpanInScope ignored = tracer.withSpan(request)) {
            tx.executeWithoutResult(s -> outbox.publish("orders.created", Map.of("orderId", "o-8")));
        } finally {
            request.end();
        }
        String stored = jdbc.queryForObject("SELECT envelope FROM pso_outbox", String.class);
        assertThat(M.readTree(stored).get("trace").get("traceparent").asText()).isEqualTo("00-" + request.context().traceId() + "-" + request.context().spanId() + "-01");
        assertThat(outbox.relayOnce()).isEqualTo(1); // a relay pass runs outside any request: the stored context is the parent
        await(() -> seen.get() != null && spans.stream().anyMatch(s -> s.getName().equals("orders.events process")));
        rt.stop();
        SpanData relay = span("orders.events publish"), consumer = span("orders.events process");
        assertThat(relay.getKind()).isEqualTo(SpanKind.PRODUCER);
        assertThat(relay.getTraceId()).isEqualTo(request.context().traceId());
        assertThat(relay.getParentSpanId()).isEqualTo(request.context().spanId());
        assertThat(relay.getAttributes().asMap().toString()).contains("pso.outbox=true");
        assertThat(consumer.getTraceId()).isEqualTo(request.context().traceId());
        assertThat(seen.get().traceId()).isEqualTo(request.context().traceId());
        assertThat(seen.get().verifiedSource()).as("the relay sends the stored bytes unchanged: the signature still verifies").isEqualTo("orders-service");
        assertThat(adapter.messages("orders.events").get(0).body()).isEqualTo(stored.getBytes(StandardCharsets.UTF_8));
    }
}
