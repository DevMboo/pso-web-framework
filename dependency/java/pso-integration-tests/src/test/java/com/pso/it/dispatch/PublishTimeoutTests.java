package com.pso.it.dispatch;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.catchThrowableOfType;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.pso.dispatch.BrokerUnavailableException;
import com.pso.dispatch.DispatchAdapter;
import com.pso.dispatch.DispatchAdapter.PublishOptions;
import com.pso.dispatch.DispatchException;
import com.pso.dispatch.DispatchRuntime;
import com.pso.dispatch.Envelope;
import com.pso.dispatch.Events;
import com.pso.dispatch.IdempotencyStore;
import com.pso.dispatch.PsoDispatch;
import com.pso.dispatch.kafka.KafkaAdapter;
import com.pso.dispatch.rabbitmq.RabbitMqAdapter;
import com.pso.dispatch.redis.RedisStreamsAdapter;
import com.pso.spring.autoconfigure.problem.PsoProblemAdvice;
import java.io.IOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.MethodSource;
import org.springframework.http.ResponseEntity;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.web.context.request.ServletWebRequest;

/**
 * How long a publication waits for a broker that does not answer, and what its error says about the event. Each broker is real and behind
 * a link the test cuts (no connection) or freezes (connected, nothing arrives). Skipped without the PSO_TEST_* variables.
 */
class PublishTimeoutTests {

    static final long LIMIT = 1_000, MARGIN = 900;

    /** A TCP link to a real broker. */
    static final class Link implements AutoCloseable {
        final int port;
        volatile int target;
        volatile boolean frozen;
        private volatile ServerSocket server;
        private final Set<Socket> open = ConcurrentHashMap.newKeySet();

        Link(int target) throws IOException {
            this.target = target;
            this.server = new ServerSocket(0, 50, InetAddress.getLoopbackAddress());
            this.port = server.getLocalPort();
            accept(server);
        }

        private void accept(ServerSocket s) {
            daemon(() -> {
                while (true) {
                    Socket client = s.accept(), broker = new Socket(InetAddress.getLoopbackAddress(), target);
                    open.add(client);
                    open.add(broker);
                    daemon(() -> pump(client, broker));
                    daemon(() -> pump(broker, client));
                }
            });
        }

        private Object pump(Socket from, Socket to) throws Exception {
            byte[] b = new byte[8192];
            try {
                for (int n = from.getInputStream().read(b); n > 0; n = from.getInputStream().read(b)) {
                    while (frozen) {
                        Thread.sleep(10);
                    }
                    to.getOutputStream().write(b, 0, n);
                }
            } finally {
                from.close();
                to.close();
                open.remove(from);
            }
            return null;
        }

        private static void daemon(Callable<Object> body) {
            Thread t = new Thread(() -> {
                try {
                    body.call();
                } catch (Exception ended) {
                    // the link was cut
                }
            });
            t.setDaemon(true);
            t.start();
        }

        void cut() throws IOException {
            server.close();
            for (Socket s : open) {
                s.close();
            }
            open.clear();
        }

        void restore() throws IOException {
            frozen = false;
            if (server.isClosed()) {
                server = new ServerSocket(port, 50, InetAddress.getLoopbackAddress());
                accept(server);
            }
        }

        @Override
        public void close() throws IOException {
            cut();
        }
    }

    private final List<AutoCloseable> opened = new ArrayList<>();

    @AfterEach
    void close() throws Exception {
        for (int i = opened.size() - 1; i >= 0; i--) {
            opened.get(i).close();
        }
    }

    private static String docker(String... args) throws Exception {
        List<String> all = new ArrayList<>(List.of("docker"));
        all.addAll(List.of(args));
        Process p = new ProcessBuilder(all).redirectErrorStream(true).start();
        String out = new String(p.getInputStream().readAllBytes(), StandardCharsets.UTF_8).trim();
        assertThat(p.waitFor()).as(out).isZero();
        return out;
    }

    private static String through(String url, int port) {
        URI u = URI.create(url);
        return u.getScheme() + "://" + (u.getRawUserInfo() == null ? "" : u.getRawUserInfo() + "@") + "127.0.0.1:" + port + (u.getRawPath() == null ? "" : u.getRawPath());
    }

    private record Broker(Link link, DispatchAdapter adapter) {
    }

    private Broker broker(String provider) throws Exception {
        DispatchTests.requireBroker(provider);
        Link link;
        DispatchAdapter adapter;
        if (provider.equals("kafka")) { // clients go to the address the broker announces: it must announce the link, so the test needs a broker of its own
            link = new Link(0);
            String name = "pso-it-kafka-" + UUID.randomUUID().toString().substring(0, 8);
            docker("run", "-d", "--rm", "--name", name, "-p", "127.0.0.1::9092", "-e", "KAFKA_NODE_ID=1", "-e", "KAFKA_PROCESS_ROLES=broker,controller", "-e",
                "KAFKA_LISTENERS=PLAINTEXT://:9092,CONTROLLER://:9093", "-e", "KAFKA_ADVERTISED_LISTENERS=PLAINTEXT://127.0.0.1:" + link.port, "-e", "KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER",
                "-e", "KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT", "-e", "KAFKA_CONTROLLER_QUORUM_VOTERS=1@localhost:9093", "-e",
                "KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1", "-e", "KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS=0", "apache/kafka:3.8.0");
            opened.add(() -> docker("rm", "-f", name));
            String at = docker("port", name, "9092").lines().findFirst().orElseThrow();
            link.target = Integer.parseInt(at.substring(at.lastIndexOf(':') + 1));
            DispatchTests.until(() -> {
                try {
                    return docker("logs", name).contains("Kafka Server started");
                } catch (Exception | AssertionError e) {
                    return false;
                }
            }, 60_000);
            adapter = new KafkaAdapter(new KafkaAdapter.Config(List.of("127.0.0.1:" + link.port), "publish-timeout", true, 1, 1, false, null, null, null));
        } else {
            String url = DispatchTests.env(provider.equals("redis") ? "PSO_TEST_REDIS_URL" : "PSO_TEST_RABBITMQ_URL");
            link = new Link(URI.create(url).getPort());
            adapter = provider.equals("redis") ? new RedisStreamsAdapter(new RedisStreamsAdapter.Config(through(url, link.port), 1000, Duration.ofSeconds(30), Duration.ofMillis(200), true))
                : new RabbitMqAdapter(new RabbitMqAdapter.Config(through(url, link.port), "pso."));
        }
        opened.add(link);
        opened.add(adapter::close);
        adapter.connect();
        return new Broker(link, adapter);
    }

    private static Envelope event(String id) {
        return Envelope.create("it.limit", 1, "it-service", new ObjectMapper().createObjectNode(), null, null, null, id);
    }

    private static String send(DispatchAdapter a, String channel, String id) {
        a.publish(channel, event(id), new PublishOptions(null, LIMIT, Map.of()));
        return id;
    }

    /** The publication fails, in time. */
    private static BrokerUnavailableException refused(DispatchAdapter a, String channel, String id) {
        long t = System.nanoTime();
        BrokerUnavailableException e = catchThrowableOfType(BrokerUnavailableException.class, () -> send(a, channel, id));
        assertThat(e).as("publishing %s", id).isNotNull();
        assertThat(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - t)).as(e.getMessage()).isLessThan(LIMIT + MARGIN);
        assertThat(e.code()).isEqualTo(e.mayBeDelivered() ? "PSO_DISPATCH_TIMEOUT" : "PSO_DISPATCH_UNAVAILABLE");
        return e;
    }

    /** The broker is back: publishing works again without a restart of the service. */
    private static void again(DispatchAdapter a, String channel, String id) throws Exception {
        DispatchTests.until(() -> {
            try {
                send(a, channel, id);
                return true;
            } catch (DispatchException e) {
                return false;
            }
        }, 60_000);
    }

    @ParameterizedTest(name = "{0}")
    @MethodSource("com.pso.it.dispatch.DispatchTests#providers")
    @Timeout(240)
    void aBrokerThatDoesNotAnswerIsGivenUpInTimeAndPublishingGoesOnAfterwards(String provider) throws Exception {
        Broker b = broker(provider);
        DispatchAdapter a = b.adapter();
        String channel = "it-limit-" + UUID.randomUUID().toString().substring(0, 8);
        Set<String> got = ConcurrentHashMap.newKeySet();
        var consumer = a.subscribe(new DispatchAdapter.Subscription(channel, "it", 1, 10, d -> {
            got.add(Envelope.parse(d.body(), 100_000).id());
            d.ack();
        }));
        opened.add(() -> consumer.stop(1000));
        a.publish(channel, event("event-first"), PublishOptions.none());
        DispatchTests.until(() -> got.contains("event-first"), 30_000);

        // frozen: the event left the service, so nobody can say that it will not arrive
        b.link().frozen = true;
        assertThat(refused(a, channel, "event-frozen").mayBeDelivered()).isTrue();
        // a channel used for the first time needs an answer before anything is sent
        if (!provider.equals("redis")) {
            assertThat(refused(a, channel + "-new", "event-new").mayBeDelivered()).isFalse();
        }
        // callers do not wait for each other
        ExecutorService callers = Executors.newFixedThreadPool(10);
        long t = System.nanoTime();
        List<Future<BrokerUnavailableException>> all = new ArrayList<>();
        for (int i = 0; i < 10; i++) {
            String id = "event-many-" + i;
            all.add(callers.submit(() -> refused(a, channel, id)));
        }
        for (Future<BrokerUnavailableException> f : all) {
            f.get();
        }
        callers.shutdown();
        assertThat(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - t)).isLessThan(LIMIT + 2 * MARGIN);
        b.link().restore();
        again(a, channel, "event-thawed");
        DispatchTests.until(() -> got.contains("event-thawed"), 60_000);

        // cut: with Redis and RabbitMQ the service knows that it has no connection
        b.link().cut();
        Thread.sleep(500);
        BrokerUnavailableException down = refused(a, channel, "event-cut");
        if (!provider.equals("kafka")) {
            assertThat(down.mayBeDelivered()).as(down.getMessage()).isFalse();
        }
        b.link().restore();
        again(a, channel, "event-back");
        DispatchTests.until(() -> got.contains("event-back"), 60_000);
        Thread.sleep(1500);
        if (!down.mayBeDelivered()) {
            assertThat(got).as("an event refused as not sent never arrives").doesNotContain("event-cut", "event-new");
        }
    }

    @Test
    void theLimitIsFiveSecondsUnlessThePublicationOrTheConfigurationSaysOtherwise() {
        List<Long> asked = new ArrayList<>();
        DispatchAdapter spy = (DispatchAdapter) java.lang.reflect.Proxy.newProxyInstance(getClass().getClassLoader(), new Class<?>[] {DispatchAdapter.class}, (p, m, args) -> {
            if (m.getName().equals("publish")) {
                asked.add(((PublishOptions) args[2]).timeoutMillis());
            }
            return null;
        });
        Events.Registry events = new Events.Registry();
        events.add(new Events.Decl("it.limit", 1, "it-limit", null, "full", List.of(), true, null, null));
        DispatchRuntime rt = new DispatchRuntime(new DispatchRuntime.Settings("it-service"), spy, events, new IdempotencyStore.Memory(), new ObjectMapper());
        rt.publish("it.limit", Map.of());
        rt.publish("it.limit", Map.of(), new PsoDispatch.PublishInput(null, null, null, null, 2000));
        rt.publishTimeout(Duration.ofMillis(100)).publish("it.limit", Map.of());
        rt.publishTimeout(Duration.ZERO).publish("it.limit", Map.of());
        assertThat(asked).containsExactly(5000L, 2000L, 100L, 0L);
        for (Duration wrong : List.of(Duration.ofMillis(99), Duration.ofMinutes(11), Duration.ofSeconds(-1))) {
            assertThatThrownBy(() -> rt.publishTimeout(wrong)).isInstanceOfSatisfying(DispatchException.class, e -> assertThat(e.code()).isEqualTo("PSO_DISPATCH_PUBLISH_TIMEOUT"));
        }
        assertThat(DispatchTests.failure("pso.dispatch.enabled=true", "pso.dispatch.provider=memory", "pso.dispatch.publish-timeout=1ms")).contains("PSO_DISPATCH_PUBLISH_TIMEOUT", "100ms");
        // the variable of the orchestrators sets it too
        var environment = new org.springframework.core.env.StandardEnvironment();
        environment.getPropertySources().replace("systemEnvironment", new org.springframework.core.env.SystemEnvironmentPropertySource("systemEnvironment", Map.of("PSO_DISPATCH_PUBLISH_TIMEOUT", "2s")));
        assertThat(org.springframework.boot.context.properties.bind.Binder.get(environment).bind("pso.dispatch", com.pso.spring.autoconfigure.PsoProperties.Dispatch.class).get().getPublishTimeout())
            .isEqualTo(Duration.ofSeconds(2));
    }

    @org.springframework.web.bind.annotation.RestController
    static class Orders {
        private final PsoDispatch dispatch;

        Orders(PsoDispatch dispatch) {
            this.dispatch = dispatch;
        }

        @org.springframework.web.bind.annotation.PostMapping("/orders")
        String place() {
            dispatch.publish("it.user-created", DispatchTests.event("limit", 1, "ok"));
            return "placed";
        }
    }

    /** these tests turn the security of PSO off, and Spring's own one would refuse the request */
    static class Open {
        @org.springframework.context.annotation.Bean
        org.springframework.security.web.SecurityFilterChain open(org.springframework.security.config.annotation.web.builders.HttpSecurity http) throws Exception {
            return http.csrf(c -> c.disable()).authorizeHttpRequests(a -> a.anyRequest().permitAll()).build();
        }
    }

    @Test
    void aRunningServiceAnswers503WhileTheBrokerIsAwayAndGoesOnAfterwards() throws Exception {
        DispatchTests.requireBroker("redis");
        Link link = new Link(URI.create(DispatchTests.env("PSO_TEST_REDIS_URL")).getPort());
        opened.add(link);
        var ctx = new org.springframework.boot.builder.SpringApplicationBuilder(DispatchApp.class, Orders.class, Open.class).properties(DispatchTests.props("redis", DispatchTests.service(),
            "pso.dispatch.redis.url=" + through(DispatchTests.env("PSO_TEST_REDIS_URL"), link.port), "pso.dispatch.publish-timeout=1s").toArray(new String[0])).run();
        opened.add(ctx);
        var client = java.net.http.HttpClient.newHttpClient();
        var request = java.net.http.HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + ctx.getEnvironment().getProperty("local.server.port") + ctx.getBean(com.pso.spring.autoconfigure.PsoServiceInfo.class).prefix() + "/orders"))
            .POST(java.net.http.HttpRequest.BodyPublishers.noBody()).build();
        Callable<java.net.http.HttpResponse<String>> post = () -> client.send(request, java.net.http.HttpResponse.BodyHandlers.ofString());
        var placed = post.call();
        assertThat(placed.body()).as("status %s", placed.statusCode()).isEqualTo("placed");
        link.frozen = true;
        assertThat(post.call()).satisfies(r -> assertThat(r.statusCode()).isEqualTo(503), r -> assertThat(r.body()).contains("PSO_EVENT_NOT_CONFIRMED"));
        link.restore();
        link.cut();
        Thread.sleep(500);
        var refused = post.call();
        assertThat(refused.statusCode()).as(refused.body()).isEqualTo(503);
        assertThat(refused.headers().firstValue("content-type").orElse("")).startsWith("application/problem+json");
        assertThat(refused.body()).contains("PSO_EVENT_NOT_SENT").doesNotContain("127.0.0.1", "redis");
        link.restore();
        DispatchTests.until(() -> {
            try {
                return post.call().statusCode() == 200;
            } catch (Exception e) {
                return false;
            }
        }, 60_000);
    }

    @Test
    void aRequestThatCannotPublishIsAnsweredLikeInTheOrchestrators() throws Exception {
        assertThat(answer(BrokerUnavailableException.notSent("orders", "x"))).containsEntry("status", 503).containsEntry("code", "PSO_EVENT_NOT_SENT");
        assertThat(answer(new IllegalStateException("wrapped", BrokerUnavailableException.notConfirmed("orders", "secret-host")))).containsEntry("status", 503)
            .containsEntry("code", "PSO_EVENT_NOT_CONFIRMED").doesNotContainValue("secret-host");
        assertThat(answer(new DispatchException("PSO_DISPATCH_SCHEMA", "x"))).as("any other failure is what it was").containsEntry("status", 500).containsEntry("code", "PSO_INTERNAL_ERROR");
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> answer(Exception e) throws Exception {
        var handler = PsoProblemAdvice.class.getDeclaredMethod("unexpected", Exception.class, org.springframework.web.context.request.WebRequest.class);
        handler.setAccessible(true);
        ResponseEntity<Object> r = (ResponseEntity<Object>) handler.invoke(new PsoProblemAdvice(), e, new ServletWebRequest(new MockHttpServletRequest("POST", "/orders")));
        Map<String, Object> body = (Map<String, Object>) r.getBody();
        assertThat(r.getStatusCode().value()).isEqualTo(body.get("status"));
        return body;
    }
}
