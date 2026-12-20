package com.pso.it.app;

import com.pso.spring.http.PsoHttpClient;
import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/** Calls a configured remote service through PsoHttpClient so the call can be traced end to end. */
@RestController
@RequestMapping("/trace")
public class ObservabilityProbeController {

    private final PsoHttpClient http;

    public ObservabilityProbeController(PsoHttpClient http) {
        this.http = http;
    }

    @GetMapping("/call")
    public Map<String, String> call() {
        return Map.of("remote", http.get("up", "/ping", String.class));
    }

    private static final org.slf4j.Logger LOG = org.slf4j.LoggerFactory.getLogger(ObservabilityProbeController.class);

    /** Prints one WARN line carrying secrets, inside the request's span (OTLP logs export: redaction, severity, trace id). */
    @GetMapping("/log")
    public Map<String, String> log() {
        org.slf4j.MDC.put("probe", "otel-log-mdc");
        try {
            LOG.warn("otel-log-probe Authorization: Bearer abcdefghijklmnopqrstuvwxyz password=hunter2secret");
        } finally {
            org.slf4j.MDC.remove("probe");
        }
        return Map.of("logged", "true");
    }
}
