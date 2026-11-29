package com.pso.interop;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.pso.dispatch.ConsumeContext;
import com.pso.dispatch.PsoDispatch;
import com.pso.dispatch.PsoEventHandler;
import java.io.InputStream;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.TreeMap;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.WebApplicationType;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Conditional;
import org.springframework.context.annotation.ConditionContext;
import org.springframework.core.type.AnnotatedTypeMetadata;

/**
 * PSO Dispatch interoperability agent (Spring Boot). Line protocol: READY | RECEIVED json | PUBLISHED provider | ERROR code message.
 * Everything goes through the PSO starters: the configuration is the pso.dispatch.* properties a generated service declares.
 */
@SpringBootApplication
public class Agent {
    static final ObjectMapper JSON = new ObjectMapper();

    public static void main(String[] args) throws Exception {
        Map<String, String> e = System.getenv();
        boolean consume = "consume".equals(e.get("CL_MODE"));
        Map<String, Object> p = new HashMap<>();
        // the consumer group defaults to the service name: a consumer is named after its (unique) group
        p.put("spring.application.name", consume ? e.get("CL_GROUP") : e.get("CL_SOURCE"));
        p.put("spring.main.banner-mode", "off");
        p.put("logging.level.root", "ERROR");
        p.put("pso.dispatch.enabled", "true");
        p.put("pso.dispatch.provider", e.get("CL_PROVIDER"));
        p.put("pso.dispatch.trust.mode", e.getOrDefault("CL_TRUST_MODE", "off").isEmpty() ? "off" : e.getOrDefault("CL_TRUST_MODE", "off"));
        if (e.get("PSO_DISPATCH_SIGNING_KEY") != null) p.put("pso.dispatch.signing-key", e.get("PSO_DISPATCH_SIGNING_KEY"));
        p.put("pso.dispatch.retry.initial-delay", "20ms");
        p.put("pso.dispatch.redis.url", e.getOrDefault("PSO_TEST_REDIS_URL", ""));
        p.put("pso.dispatch.redis.stream-creation", "auto");
        p.put("pso.dispatch.redis.block", "300ms");
        p.put("pso.dispatch.rabbitmq.url", e.getOrDefault("PSO_TEST_RABBITMQ_URL", ""));
        p.put("pso.dispatch.rabbitmq.exchange-prefix", "pso.");
        p.put("pso.dispatch.kafka.bootstrap-servers", e.getOrDefault("PSO_TEST_KAFKA_BROKERS", ""));
        p.put("pso.dispatch.kafka.topic-creation", "auto");
        p.put("pso.dispatch.kafka.partitions", "1");
        p.put("pso.dispatch.kafka.replication-factor", "1");
        p.put("pso.dispatch.kafka.ssl", "false");
        SpringApplication app = new SpringApplication(Agent.class);
        app.setWebApplicationType(WebApplicationType.NONE);
        app.setDefaultProperties(p);
        ConfigurableApplicationContext ctx = app.run(args);
        if (consume) {
            System.out.println("READY");
            System.out.flush();
            InputStream in = System.in;
            while (in.read() >= 0) { /* until stdin closes */ }
        } else {
            try {
                var r = ctx.getBean(PsoDispatch.class).publish(e.get("CL_TYPE"), JSON.readTree(e.get("CL_PAYLOAD")),
                    new PsoDispatch.PublishInput(e.get("CL_CORRELATION"), null, null, e.get("CL_ID"), 0));
                System.out.println("PUBLISHED " + r.provider());
            } catch (com.pso.dispatch.DispatchException ex) {
                System.out.println("ERROR " + ex.code() + " " + ex.getMessage());
            }
            System.out.flush();
        }
        ctx.close();
        System.exit(0);
    }

    static final class ConsumeMode implements org.springframework.context.annotation.Condition {
        @Override public boolean matches(ConditionContext c, AnnotatedTypeMetadata m) { return "consume".equals(System.getenv("CL_MODE")); }
    }

    @Bean @Conditional(ConsumeMode.class)
    Printer printer() { return new Printer(); }

    /** The consumers: @PsoEventHandler methods, registered by the PSO auto-configuration exactly like a generated service's handlers. */
    static class Printer {
        @PsoEventHandler("it.user-created")
        public void userCreated(JsonNode payload, ConsumeContext ctx) throws Exception { print(payload, ctx); }

        @PsoEventHandler("it.order-placed")
        public void orderPlaced(JsonNode payload, ConsumeContext ctx) throws Exception { print(payload, ctx); }

        private static synchronized void print(JsonNode payload, ConsumeContext ctx) throws Exception {
            var env = ctx.envelope();
            ObjectNode o = JSON.createObjectNode();
            o.put("type", env.type()); o.put("id", env.id()); o.put("source", env.source()); o.put("correlationId", env.correlationId()); o.put("version", env.version());
            if (ctx.verifiedSource() != null) o.put("verifiedSource", ctx.verifiedSource()); else o.putNull("verifiedSource");
            o.set("payload", payload);
            o.put("canonical", JSON.writeValueAsString(sorted(payload)));
            System.out.println("RECEIVED " + JSON.writeValueAsString(o));
            System.out.flush();
        }

        /** keys sorted recursively (the matrix compares JSON.stringify of the sorted payload) */
        private static Object sorted(JsonNode n) {
            if (n.isObject()) { Map<String, Object> m = new TreeMap<>(); for (Iterator<Map.Entry<String, JsonNode>> it = n.fields(); it.hasNext();) { var f = it.next(); m.put(f.getKey(), sorted(f.getValue())); } return m; }
            if (n.isArray()) { var l = new java.util.ArrayList<Object>(); n.forEach((x) -> l.add(sorted(x))); return l; }
            return n;
        }
    }
}
