package com.pso.spring.http;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.pso.spring.autoconfigure.PsoProperties;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.IntFunction;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpMethod;

/**
 * Retries and the circuit breaker of {@link DefaultPsoHttpClient} against a REAL local HTTP server (the JDK's HttpServer on an
 * ephemeral loopback port, counting the requests that reach it). The semantics are the ones the orchestrator and the native SDKs share.
 */
class ResilienceTests {

    /** status (and optional Retry-After) per request number, starting at 1 */
    record Answer(int status, String retryAfter) { }

    private HttpServer server;
    private final List<Long> hits = new CopyOnWriteArrayList<>();
    private final List<String> bodies = new CopyOnWriteArrayList<>();
    private volatile IntFunction<Answer> answers = n -> new Answer(200, null);

    private int start() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", ex -> {
            bodies.add(new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            hits.add(System.currentTimeMillis());
            Answer a = answers.apply(hits.size());
            byte[] body = ("{\"n\":" + hits.size() + "}").getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", "application/json");
            if (a.retryAfter() != null) {
                ex.getResponseHeaders().set("Retry-After", a.retryAfter());
            }
            ex.sendResponseHeaders(a.status(), body.length);
            ex.getResponseBody().write(body);
            ex.close();
        });
        server.start();
        return server.getAddress().getPort();
    }

    @AfterEach
    void stop() {
        if (server != null) {
            server.stop(0);
        }
    }

    record N(int n) { }

    private DefaultPsoHttpClient client(int port, java.util.function.Consumer<PsoProperties.Remote> tune) {
        PsoProperties.Remote r = new PsoProperties.Remote();
        r.setBaseUrl("http://127.0.0.1:" + port);
        r.getRetry().setBackoff(Duration.ofMillis(5));
        r.getRetry().setMaxBackoff(Duration.ofMillis(20));
        tune.accept(r);
        PsoProperties p = new PsoProperties();
        p.getHttp().getClient().getServices().put("stock", r);
        return new DefaultPsoHttpClient(p);
    }

    @Test
    void getAnswered503IsRetriedUpToMaxAttempts() throws IOException {
        int port = start();
        answers = n -> new Answer(503, null);
        DefaultPsoHttpClient c = client(port, r -> r.getRetry().setMaxAttempts(3));
        PsoHttpException e = assertThrows(PsoHttpException.class, () -> c.get("stock", "/items", N.class));
        assertEquals(503, e.status());
        assertEquals(3, hits.size());
        assertEquals(2L, c.retries().get("stock"));
    }

    @Test
    void successOnSecondAttemptAndPermanentFailuresAreNotRetried() throws IOException {
        int port = start();
        answers = n -> new Answer(n == 1 ? 502 : 200, null);
        DefaultPsoHttpClient c = client(port, r -> r.getRetry().setMaxAttempts(3));
        assertEquals(2, c.get("stock", "/items", N.class).n());
        hits.clear();
        answers = n -> new Answer(500, null);
        assertThrows(PsoHttpException.class, () -> c.get("stock", "/items", N.class));
        assertEquals(1, hits.size(), "500 is not retried");
        hits.clear();
        answers = n -> new Answer(404, null);
        assertThrows(PsoHttpException.class, () -> c.get("stock", "/items", N.class));
        assertEquals(1, hits.size(), "404 is not retried");
    }

    @Test
    void postIsRetriedOnlyWithIdempotencyKeyAndTheFlag() throws IOException {
        int port = start();
        answers = n -> new Answer(503, null);
        DefaultPsoHttpClient plain = client(port, r -> r.getRetry().setMaxAttempts(3));
        assertThrows(PsoHttpException.class, () -> plain.post("stock", "/items", Map.of("a", 1), N.class));
        assertEquals(1, hits.size());
        assertThrows(PsoHttpException.class, () -> plain.exchange(PsoRequest.of(HttpMethod.POST, "stock", "/items").body(Map.of("a", 1)).idempotencyKey("k1"), N.class));
        assertEquals(2, hits.size(), "the key alone is not enough");
        DefaultPsoHttpClient flagged = client(port, r -> { r.getRetry().setMaxAttempts(3); r.getRetry().setRetryNonIdempotent(true); });
        assertThrows(PsoHttpException.class, () -> flagged.exchange(PsoRequest.of(HttpMethod.POST, "stock", "/items").body(Map.of("a", 1)).idempotencyKey("k1"), N.class));
        assertEquals(5, hits.size());
        assertEquals(List.of("{\"a\":1}", "{\"a\":1}", "{\"a\":1}"), bodies.subList(2, 5));
    }

    @Test
    void retryAfterIsHonouredBeyondMaxBackoff() throws IOException {
        int port = start();
        answers = n -> n == 1 ? new Answer(503, "1") : new Answer(200, null);
        DefaultPsoHttpClient c = client(port, r -> { });
        assertEquals(2, c.get("stock", "/items", N.class).n());
        long gap = hits.get(1) - hits.get(0);
        assertTrue(gap >= 950, "waited " + gap + " ms");
    }

    @Test
    void backoffIsBoundedAndTheDeadlineStopsRetries() throws IOException {
        int port = start();
        answers = n -> new Answer(504, null);
        DefaultPsoHttpClient c = client(port, r -> { r.getRetry().setMaxAttempts(4); r.getRetry().setBackoff(Duration.ofMillis(40)); r.getRetry().setMaxBackoff(Duration.ofMillis(60)); });
        long t0 = System.currentTimeMillis();
        assertThrows(PsoHttpException.class, () -> c.get("stock", "/items", N.class));
        assertEquals(4, hits.size());
        assertTrue(System.currentTimeMillis() - t0 < 40 + 60 + 60 + 1500, "bounded by the caps");

        hits.clear();
        answers = n -> new Answer(503, "30");
        DefaultPsoHttpClient d = client(port, r -> { r.getRetry().setMaxAttempts(5); r.getRetry().setDeadline(Duration.ofSeconds(2)); });
        long t1 = System.currentTimeMillis();
        assertThrows(PsoHttpException.class, () -> d.get("stock", "/items", N.class));
        assertEquals(1, hits.size(), "a Retry-After beyond the deadline is not waited for");
        assertTrue(System.currentTimeMillis() - t1 < 1500);
    }

    @Test
    void circuitOpensFailsFastHalfOpensAndCloses() throws Exception {
        int port = start();
        AtomicInteger status = new AtomicInteger(500);
        answers = n -> new Answer(status.get(), null);
        DefaultPsoHttpClient c = client(port, r -> {
            r.getRetry().setMaxAttempts(1);
            r.getCircuitBreaker().setEnabled(true);
            r.getCircuitBreaker().setFailureThreshold(3);
            r.getCircuitBreaker().setOpenDuration(Duration.ofMillis(300));
        });
        for (int i = 0; i < 3; i++) {
            assertThrows(PsoHttpException.class, () -> c.get("stock", "/items", N.class));
        }
        assertEquals(3, hits.size());
        assertEquals(PsoCircuitBreaker.State.OPEN, c.circuits().get("stock").state());
        PsoHttpException fast = assertThrows(PsoHttpException.class, () -> c.get("stock", "/items", N.class));
        assertEquals(PsoHttpException.Kind.CIRCUIT_OPEN, fast.kind());
        assertEquals("upstream_unavailable", PsoHttpProblemAdvice.legacyOf(fast));
        assertEquals(1L, fast.retryAfterSeconds());
        assertEquals(3, hits.size(), "nothing is sent while the circuit is open");
        Thread.sleep(350);
        status.set(503); // the probe fails: open again
        assertThrows(PsoHttpException.class, () -> c.get("stock", "/items", N.class));
        assertEquals(4, hits.size());
        assertEquals(PsoCircuitBreaker.State.OPEN, c.circuits().get("stock").state());
        assertEquals(2L, c.circuits().get("stock").opens());
        Thread.sleep(350);
        status.set(404); // an answer: the service is healthy again
        assertThrows(PsoHttpException.class, () -> c.get("stock", "/items", N.class));
        assertEquals(PsoCircuitBreaker.State.CLOSED, c.circuits().get("stock").state());
        status.set(200);
        assertEquals(6, c.get("stock", "/items", N.class).n());
    }

    @Test
    void retriesStopWhenTheCircuitOpensDuringTheCall() throws IOException {
        int port = start();
        answers = n -> new Answer(503, null);
        DefaultPsoHttpClient c = client(port, r -> {
            r.getRetry().setMaxAttempts(5);
            r.getCircuitBreaker().setEnabled(true);
            r.getCircuitBreaker().setFailureThreshold(2);
        });
        PsoHttpException e = assertThrows(PsoHttpException.class, () -> c.get("stock", "/items", N.class));
        assertEquals(2, hits.size());
        assertEquals(PsoHttpException.Kind.REMOTE_SERVER_ERROR, e.kind(), "the last real failure, not the circuit");
        assertNull(e.retryAfterSeconds());
    }

    @Test
    void breakerIsOffByDefaultAndInvalidSettingsAreRefusedAtStartUp() throws IOException {
        int port = start();
        DefaultPsoHttpClient c = client(port, r -> { });
        assertFalse(c.circuits().containsKey("stock"));
        IllegalStateException bad = assertThrows(IllegalStateException.class, () -> client(port, r -> { r.getRetry().setBackoff(Duration.ofMillis(500)); r.getRetry().setMaxBackoff(Duration.ofMillis(100)); }));
        assertTrue(bad.getMessage().contains("pso.http.client.services.stock") && bad.getMessage().contains("max-backoff"), bad.getMessage());
        IllegalStateException open = assertThrows(IllegalStateException.class, () -> client(port, r -> r.getCircuitBreaker().setOpenDuration(Duration.ofMillis(10))));
        assertTrue(open.getMessage().contains("open-duration"), open.getMessage());
    }

    @Test
    void backoffAndRetryAfterParsing() {
        PsoProperties.Retry r = new PsoProperties.Retry();
        r.setBackoff(Duration.ofMillis(100));
        r.setMaxBackoff(Duration.ofMillis(350));
        for (int i = 0; i < 200; i++) {
            assertTrue(DefaultPsoHttpClient.backoff(r, 1) <= 100);
            assertTrue(DefaultPsoHttpClient.backoff(r, 3) <= 350);
        }
        assertEquals(2000L, DefaultPsoHttpClient.retryAfterMillis("2"));
        assertNull(DefaultPsoHttpClient.retryAfterMillis("soon"));
        assertTrue(DefaultPsoHttpClient.retryAfterMillis("Thu, 01 Jan 2099 00:00:00 GMT") > 0);
    }
}
