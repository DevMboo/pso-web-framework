package com.pso.spring.observability;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.LoggerContext;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.Appender;
import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.instrumentation.logback.appender.v1_0.OpenTelemetryAppender;
import io.opentelemetry.sdk.logs.export.LogRecordExporter;
import java.util.Iterator;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.beans.factory.InitializingBean;
import org.springframework.beans.factory.config.BeanPostProcessor;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;

/**
 * OTLP logs (opt-in: {@code PSO_OTEL_LOGS=true} with {@code OTEL_EXPORTER_OTLP_ENDPOINT}, see {@link PsoObservabilityEnvironment}). Spring
 * Boot creates the OTLP log exporter and the {@code SdkLoggerProvider} (bounded batch processor, flushed on shutdown) but does not bridge
 * Logback: this configuration attaches the official OpenTelemetry Logback appender to the root logger programmatically (no
 * logback-spring.xml needed), so every line the service prints (same level filter) is also exported, with the trace / span id of the
 * active span, MDC and key-value pairs as attributes. Every exporter is wrapped so body and string attributes are redacted with PSO's
 * log redaction before export. Nothing of this exists when logs export is off.
 */
@AutoConfiguration(afterName = {
    "org.springframework.boot.actuate.autoconfigure.opentelemetry.OpenTelemetryAutoConfiguration",
    "org.springframework.boot.actuate.autoconfigure.logging.OpenTelemetryLoggingAutoConfiguration",
    "org.springframework.boot.actuate.autoconfigure.logging.otlp.OtlpLoggingAutoConfiguration"})
@ConditionalOnClass(name = {"io.opentelemetry.instrumentation.logback.appender.v1_0.OpenTelemetryAppender", "ch.qos.logback.classic.LoggerContext",
    "io.opentelemetry.sdk.logs.export.LogRecordExporter", "com.pso.spring.autoconfigure.logging.PsoLogRedaction"})
@ConditionalOnProperty(name = "management.otlp.logging.export.enabled", havingValue = "true")
public class PsoOtelLogsAutoConfiguration {

    /** Wraps every LogRecordExporter bean so nothing is exported unredacted. */
    @Bean
    static BeanPostProcessor psoLogRecordRedaction() {
        return new BeanPostProcessor() {
            @Override
            public Object postProcessAfterInitialization(Object bean, String beanName) {
                return bean instanceof LogRecordExporter e && !(bean instanceof RedactingLogRecordExporter) ? new RedactingLogRecordExporter(e) : bean;
            }
        };
    }

    @Bean
    @ConditionalOnBean(OpenTelemetry.class)
    PsoLogbackBridge psoLogbackBridge(OpenTelemetry openTelemetry) {
        return new PsoLogbackBridge(openTelemetry);
    }

    /** Attaches the OpenTelemetry appender to the root Logback logger for the life of the application context. */
    static final class PsoLogbackBridge implements InitializingBean, DisposableBean {
        static final String NAME = "PSO_OTEL_LOGS";
        private final OpenTelemetry openTelemetry;
        private OpenTelemetryAppender appender;
        private Logger root;

        PsoLogbackBridge(OpenTelemetry openTelemetry) {
            this.openTelemetry = openTelemetry;
        }

        @Override
        public void afterPropertiesSet() {
            if (!(org.slf4j.LoggerFactory.getILoggerFactory() instanceof LoggerContext context)) {
                return; // another logging backend: nothing to bridge
            }
            root = context.getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME);
            for (Iterator<Appender<ILoggingEvent>> it = root.iteratorForAppenders(); it.hasNext(); ) {
                if (it.next() instanceof OpenTelemetryAppender) {
                    // the application configured the appender itself (logback-spring.xml): hand it the SDK, add nothing
                    OpenTelemetryAppender.install(openTelemetry);
                    root = null;
                    return;
                }
            }
            OpenTelemetryAppender a = new OpenTelemetryAppender();
            a.setName(NAME);
            a.setContext(context);
            a.setOpenTelemetry(openTelemetry);
            a.setCaptureMdcAttributes("*");
            a.setCaptureKeyValuePairAttributes(true);
            a.setCaptureCodeAttributes(false);
            a.setCaptureExperimentalAttributes(false);
            a.start();
            root.addAppender(a);
            appender = a;
        }

        @Override
        public void destroy() {
            if (root != null && appender != null) {
                root.detachAppender(appender);
                appender.stop();
            }
            appender = null;
            root = null;
        }
    }
}
