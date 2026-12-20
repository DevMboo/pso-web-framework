package com.pso.spring.observability;

import com.pso.spring.autoconfigure.logging.PsoLogRedaction;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.common.AttributeType;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.api.common.AttributesBuilder;
import io.opentelemetry.api.common.Value;
import io.opentelemetry.api.common.ValueType;
import io.opentelemetry.api.logs.Severity;
import io.opentelemetry.api.trace.SpanContext;
import io.opentelemetry.sdk.common.CompletableResultCode;
import io.opentelemetry.sdk.common.InstrumentationScopeInfo;
import io.opentelemetry.sdk.logs.data.Body;
import io.opentelemetry.sdk.logs.data.LogRecordData;
import io.opentelemetry.sdk.logs.export.LogRecordExporter;
import io.opentelemetry.sdk.resources.Resource;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;

/**
 * Applies PSO's log redaction ({@link PsoLogRedaction#redact}: JWTs, bearer / basic credentials, credentials in URLs, password / secret /
 * token / api key pairs) to the body and every string attribute of each record BEFORE it reaches the real exporter, so an exported log
 * line never carries more than a redacted printed one.
 */
final class RedactingLogRecordExporter implements LogRecordExporter {

    private final LogRecordExporter delegate;

    RedactingLogRecordExporter(LogRecordExporter delegate) {
        this.delegate = delegate;
    }

    LogRecordExporter delegate() {
        return delegate;
    }

    @Override
    public CompletableResultCode export(Collection<LogRecordData> logs) {
        List<LogRecordData> out = new ArrayList<>(logs.size());
        for (LogRecordData d : logs) {
            out.add(new Redacted(d));
        }
        return delegate.export(out);
    }

    @Override
    public CompletableResultCode flush() {
        return delegate.flush();
    }

    @Override
    public CompletableResultCode shutdown() {
        return delegate.shutdown();
    }

    @Override
    public String toString() {
        return "RedactingLogRecordExporter{" + delegate + "}";
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    static Attributes redact(Attributes attributes) {
        if (attributes == null || attributes.isEmpty()) {
            return attributes;
        }
        AttributesBuilder b = Attributes.builder();
        attributes.forEach((key, value) -> {
            if (key.getType() == AttributeType.STRING) {
                b.put((AttributeKey<String>) key, PsoLogRedaction.redact((String) value));
            } else if (key.getType() == AttributeType.STRING_ARRAY) {
                List<String> redacted = new ArrayList<>();
                for (Object s : (List<?>) value) {
                    redacted.add(PsoLogRedaction.redact((String) s));
                }
                b.put((AttributeKey<List<String>>) key, redacted);
            } else {
                b.put((AttributeKey) key, value);
            }
        });
        return b.build();
    }

    /** A redacted view of one record: body and string attributes redacted, everything else (trace context, severity, time) unchanged. */
    static final class Redacted implements LogRecordData {
        private final LogRecordData d;
        private final Value<?> body;
        private final Attributes attributes;

        Redacted(LogRecordData d) {
            this.d = d;
            Value<?> v = d.getBodyValue();
            this.body = v != null && v.getType() == ValueType.STRING ? Value.of(PsoLogRedaction.redact((String) v.getValue())) : v;
            this.attributes = redact(d.getAttributes());
        }

        @Override public Resource getResource() { return d.getResource(); }
        @Override public InstrumentationScopeInfo getInstrumentationScopeInfo() { return d.getInstrumentationScopeInfo(); }
        @Override public long getTimestampEpochNanos() { return d.getTimestampEpochNanos(); }
        @Override public long getObservedTimestampEpochNanos() { return d.getObservedTimestampEpochNanos(); }
        @Override public SpanContext getSpanContext() { return d.getSpanContext(); }
        @Override public Severity getSeverity() { return d.getSeverity(); }
        @Override public String getSeverityText() { return d.getSeverityText(); }
        @Override public Value<?> getBodyValue() { return body; }
        @Override public Attributes getAttributes() { return attributes; }
        @Override public int getTotalAttributeCount() { return d.getTotalAttributeCount(); }

        @Override
        @SuppressWarnings("deprecation")
        public Body getBody() {
            return body == null ? Body.empty() : Body.string(body.asString());
        }
    }
}
