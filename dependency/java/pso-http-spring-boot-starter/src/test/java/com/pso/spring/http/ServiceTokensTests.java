package com.pso.spring.http;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.pso.spring.autoconfigure.PsoProperties;
import com.sun.net.httpserver.HttpServer;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.env.OriginTrackedMapPropertySource;
import org.springframework.core.env.StandardEnvironment;
import org.springframework.security.authentication.TestingAuthenticationToken;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.jwt.Jwt;

/**
 * Service credentials (client credentials, RFC 8693 token exchange) on {@link DefaultPsoHttpClient}, against a REAL token endpoint and a
 * REAL remote service (JDK HTTP servers on loopback; nothing of the HTTP layer is replaced).
 */
class ServiceTokensTests {

    record Call(String authorization, String contentType, Map<String, String> form) { }

    private final List<HttpServer> servers = new ArrayList<>();
    private final List<Call> idpCalls = new CopyOnWriteArrayList<>();
    private final List<String> seen = new CopyOnWriteArrayList<>();
    private final AtomicReference<Function<Call, String[]>> reply = new AtomicReference<>();
    private final AtomicInteger issued = new AtomicInteger();

    @AfterEach
    void stop() {
        servers.forEach(s -> s.stop(0));
        SecurityContextHolder.clearContext();
    }

    /** status, JSON body, delay ms */
    private int idp() throws Exception {
        reply.set(c -> new String[] { "200", "{\"access_token\":\"svc-" + issued.incrementAndGet() + "\",\"token_type\":\"Bearer\",\"expires_in\":300}", "0" });
        HttpServer s = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        s.setExecutor(Executors.newCachedThreadPool());
        s.createContext("/oauth2/token", ex -> {
            String body = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            Map<String, String> form = new LinkedHashMap<>();
            for (String kv : body.split("&")) {
                String[] p = kv.split("=", 2);
                form.put(URLDecoder.decode(p[0], StandardCharsets.UTF_8), URLDecoder.decode(p.length > 1 ? p[1] : "", StandardCharsets.UTF_8));
            }
            Call c = new Call(ex.getRequestHeaders().getFirst("Authorization"), ex.getRequestHeaders().getFirst("Content-Type"), form);
            idpCalls.add(c);
            String[] r = reply.get().apply(c);
            try {
                Thread.sleep(Long.parseLong(r[2]));
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            byte[] out = r[1].getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", "application/json");
            ex.sendResponseHeaders(Integer.parseInt(r[0]), out.length);
            ex.getResponseBody().write(out);
            ex.close();
        });
        s.start();
        servers.add(s);
        return s.getAddress().getPort();
    }

    private int upstream() throws Exception {
        HttpServer s = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        s.createContext("/", ex -> {
            String a = ex.getRequestHeaders().getFirst("Authorization");
            seen.add(a == null ? "(none)" : a);
            byte[] out = "ok".getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().set("Content-Type", "text/plain");
            ex.sendResponseHeaders(200, out.length);
            ex.getResponseBody().write(out);
            ex.close();
        });
        s.start();
        servers.add(s);
        return s.getAddress().getPort();
    }

    private static PsoProperties props(int idpPort, int upPort, String mode) {
        PsoProperties p = new PsoProperties();
        PsoProperties.OAuthClient o = p.getHttp().getClient().getOauth();
        o.setTokenUri("http://127.0.0.1:" + idpPort + "/oauth2/token");
        o.setClientId("orders service");
        o.setClientSecret("s3cr:t&=+");
        PsoProperties.Remote r = new PsoProperties.Remote();
        r.setBaseUrl("http://127.0.0.1:" + upPort);
        r.getRetry().setMaxAttempts(1);
        r.getAuth().setMode(mode);
        r.getAuth().setScope("users:read users:write");
        r.getAuth().setAudience("users-api");
        r.getAuth().setResource("https://users.internal/");
        p.getHttp().getClient().getServices().put("users", r);
        return p;
    }

    private static List<String> problems(PsoProperties p, boolean production, boolean literal) {
        try {
            new DefaultPsoHttpClient(p, null, production, literal);
            return List.of();
        } catch (IllegalStateException e) {
            return List.of(e.getMessage());
        }
    }

    @Test
    void clientCredentialsTokenIsObtainedCachedAndAttachedInsteadOfTheCallersToken() throws Exception {
        int idp = idp(), up = upstream();
        DefaultPsoHttpClient client = new DefaultPsoHttpClient(props(idp, up, "client-credentials"), null, false, false);
        SecurityContextHolder.getContext().setAuthentication(caller("caller-jwt"));
        assertThat(client.get("users", "/a", String.class)).isEqualTo("ok");
        assertThat(client.get("users", "/b", String.class)).isEqualTo("ok");
        assertThat(seen).containsExactly("Bearer svc-1", "Bearer svc-1");
        assertThat(idpCalls).hasSize(1);
        Call c = idpCalls.get(0);
        assertThat(c.form()).containsExactly(Map.entry("grant_type", "client_credentials"), Map.entry("scope", "users:read users:write"), Map.entry("audience", "users-api"), Map.entry("resource", "https://users.internal/"));
        assertThat(c.contentType()).isEqualTo("application/x-www-form-urlencoded");
        assertThat(new String(Base64.getDecoder().decode(c.authorization().substring(6)), StandardCharsets.UTF_8)).isEqualTo("orders+service:s3cr%3At%26%3D%2B");
        client.destroy();
    }

    @Test
    void tokenExchangeSendsTheRfc8693RequestAndTheExchangedTokenOnly() throws Exception {
        int idp = idp(), up = upstream();
        reply.set(c -> new String[] { "200", "{\"access_token\":\"x-" + c.form().get("subject_token") + "\",\"issued_token_type\":\"urn:ietf:params:oauth:token-type:access_token\",\"token_type\":\"Bearer\",\"expires_in\":120}", "0" });
        DefaultPsoHttpClient client = new DefaultPsoHttpClient(props(idp, up, "token-exchange"), null, false, false);
        assertThatThrownBy(() -> client.get("users", "/a", String.class)).isInstanceOfSatisfying(PsoHttpException.class, e -> assertThat(e.kind()).isEqualTo(PsoHttpException.Kind.POLICY));
        assertThat(seen).isEmpty();
        SecurityContextHolder.getContext().setAuthentication(caller("caller-A"));
        client.get("users", "/a", String.class);
        client.get("users", "/a", String.class);
        assertThat(seen).containsExactly("Bearer x-caller-A", "Bearer x-caller-A");
        assertThat(idpCalls).hasSize(1);
        assertThat(idpCalls.get(0).form()).containsExactly(Map.entry("grant_type", "urn:ietf:params:oauth:grant-type:token-exchange"), Map.entry("subject_token", "caller-A"),
            Map.entry("subject_token_type", "urn:ietf:params:oauth:token-type:access_token"), Map.entry("audience", "users-api"), Map.entry("resource", "https://users.internal/"), Map.entry("scope", "users:read users:write"));
        client.destroy();
    }

    @Test
    void endpointFailureIsCredentialsUpstreamUnavailableAndNothingIsSent() throws Exception {
        int idp = idp(), up = upstream();
        reply.set(c -> new String[] { "401", "{\"error\":\"invalid_client\",\"error_description\":\"secret detail\"}", "0" });
        DefaultPsoHttpClient client = new DefaultPsoHttpClient(props(idp, up, "client-credentials"), null, false, false);
        assertThatThrownBy(() -> client.get("users", "/a", String.class)).isInstanceOfSatisfying(PsoHttpException.class, e -> {
            assertThat(e.kind()).isEqualTo(PsoHttpException.Kind.CREDENTIALS);
            assertThat(PsoHttpProblemAdvice.legacyOf(e)).isEqualTo("upstream_unavailable");
            assertThat(e.getMessage()).contains("status_401").doesNotContain("s3cr").doesNotContain("secret detail");
        });
        assertThat(seen).isEmpty();
        // not cached: the next call asks again
        reply.set(c -> new String[] { "200", "{\"access_token\":\"later\",\"token_type\":\"bearer\"}", "0" });
        client.get("users", "/a", String.class);
        assertThat(seen).containsExactly("Bearer later");
        client.destroy();
    }

    @Test
    void refreshBeforeExpirySingleFlightAndStableFailureCodes() throws Exception {
        int idp = idp();
        AtomicReference<Instant> now = new AtomicReference<>(Instant.parse("2026-01-01T00:00:00Z"));
        Clock clock = new Clock() {
            @Override public java.time.ZoneId getZone() { return ZoneOffset.UTC; }
            @Override public Clock withZone(java.time.ZoneId z) { return this; }
            @Override public Instant instant() { return now.get(); }
        };
        ServiceTokens.Settings s = new ServiceTokens.Settings(java.net.URI.create("http://127.0.0.1:" + idp + "/oauth2/token"), "c", "s", false, Duration.ofSeconds(2), Duration.ofSeconds(30), 10, null, false);
        ServiceTokens t = new ServiceTokens(s, clock);
        assertThat(t.clientCredentials(null, null, null)).isEqualTo("svc-1");
        now.set(now.get().plusSeconds(269));
        assertThat(t.clientCredentials(null, null, null)).isEqualTo("svc-1");
        now.set(now.get().plusSeconds(1));
        assertThat(t.clientCredentials(null, null, null)).as("renewed 30 s before expires_in").isEqualTo("svc-2");
        // a lifetime within the skew: used, not cached
        reply.set(c -> new String[] { "200", "{\"access_token\":\"short\",\"token_type\":\"Bearer\",\"expires_in\":10}", "0" });
        t.clientCredentials("x", null, null);
        t.clientCredentials("x", null, null);
        assertThat(t.requests.get()).isEqualTo(4);
        // single flight
        reply.set(c -> new String[] { "200", "{\"access_token\":\"one\",\"token_type\":\"Bearer\",\"expires_in\":300}", "200" });
        ExecutorService pool = Executors.newFixedThreadPool(10);
        List<Future<String>> all = new ArrayList<>();
        for (int i = 0; i < 10; i++) {
            all.add(pool.submit(() -> t.clientCredentials("shared", null, null)));
        }
        for (Future<String> f : all) {
            assertThat(f.get()).isEqualTo("one");
        }
        pool.shutdown();
        assertThat(t.requests.get()).isEqualTo(5);
        // failure codes
        Map<String, String[]> cases = new LinkedHashMap<>();
        cases.put("token_type", new String[] { "200", "{\"access_token\":\"t\",\"token_type\":\"N_A\"}", "0" });
        cases.put("invalid_response", new String[] { "200", "{\"token_type\":\"Bearer\"}", "0" });
        cases.put("redirect", new String[] { "302", "{}", "0" });
        cases.put("timeout", new String[] { "200", "{\"access_token\":\"t\",\"token_type\":\"Bearer\"}", "2500" });
        int n = 0;
        for (Map.Entry<String, String[]> c : cases.entrySet()) {
            reply.set(x -> c.getValue());
            String scope = "case" + n++;
            assertThatThrownBy(() -> t.clientCredentials(scope, null, null)).isInstanceOfSatisfying(ServiceTokens.TokenException.class, e -> assertThat(e.code()).isEqualTo(c.getKey()));
        }
    }

    @Test
    void unsafeConfigurationIsRefusedAtStartUpWithoutTheSecret(@TempDir Path dir) throws Exception {
        PsoProperties ok = props(1, 2, "client-credentials");
        assertThat(problems(ok, false, false)).isEmpty();
        assertThat(problems(ok, true, false)).singleElement().asString().contains("development-only exception");
        assertThat(problems(ok, false, true)).singleElement().asString().contains("literal").doesNotContain("s3cr");
        PsoProperties creds = props(1, 2, "client-credentials");
        creds.getHttp().getClient().getOauth().setTokenUri("https://svc:pw@idp.example/token");
        assertThat(problems(creds, false, false)).singleElement().asString().contains("credentials in the URL");
        PsoProperties http = props(1, 2, "client-credentials");
        http.getHttp().getClient().getOauth().setTokenUri("http://idp.example/token");
        assertThat(problems(http, false, false)).singleElement().asString().contains("must use https");
        PsoProperties priv = props(1, 2, "client-credentials");
        priv.getHttp().getClient().getOauth().setTokenUri("https://10.1.2.3/token");
        assertThat(problems(priv, false, false)).singleElement().asString().contains("blocked address");
        priv.getHttp().getClient().getOauth().setPrivateHosts(List.of("10.1.2.3:443"));
        assertThat(problems(priv, false, false)).isEmpty();
        PsoProperties none = props(1, 2, "client-credentials");
        none.getHttp().getClient().getOauth().setTokenUri(null);
        assertThat(problems(none, false, false)).singleElement().asString().contains("token-uri (PSO_OAUTH_TOKEN_URI)");
        PsoProperties noSecret = props(1, 2, "client-credentials");
        noSecret.getHttp().getClient().getOauth().setClientSecret(null);
        assertThat(problems(noSecret, false, false)).singleElement().asString().contains("client-secret");
        Path f = dir.resolve("secret");
        Files.writeString(f, "from-file\n");
        noSecret.getHttp().getClient().getOauth().setClientSecretFile(f.toString());
        assertThat(problems(noSecret, false, false)).isEmpty();
        PsoProperties plain = props(1, 2, "client-credentials");
        plain.getHttp().getClient().getServices().get("users").setBaseUrl("http://users.internal:8080");
        plain.getHttp().getClient().getServices().get("users").setAllowInsecureHttp(true);
        assertThat(problems(plain, false, false)).singleElement().asString().contains("never travels in clear text");
        PsoProperties badMode = props(1, 2, "password");
        assertThat(problems(badMode, false, false)).singleElement().asString().contains("auth.mode must be");
        // the literal-secret detection: a value in application.yml, but not a placeholder there and not the environment
        StandardEnvironment env = new StandardEnvironment();
        env.getPropertySources().addLast(new OriginTrackedMapPropertySource("Config resource 'application.yml'", Map.of("pso.http.client.oauth.client-secret", "hunter2")));
        assertThat(PsoHttpClientAutoConfiguration.literalInConfigFile(env, "pso.http.client.oauth.client-secret")).isTrue();
        StandardEnvironment ref = new StandardEnvironment();
        ref.getPropertySources().addLast(new OriginTrackedMapPropertySource("Config resource 'application.yml'", Map.of("pso.http.client.oauth.client-secret", "${PSO_OAUTH_CLIENT_SECRET}")));
        assertThat(PsoHttpClientAutoConfiguration.literalInConfigFile(ref, "pso.http.client.oauth.client-secret")).isFalse();
    }

    private static TestingAuthenticationToken caller(String token) {
        Jwt jwt = Jwt.withTokenValue(token).header("alg", "ES256").subject("u").audience(List.of("pso-api")).build();
        TestingAuthenticationToken a = new TestingAuthenticationToken(jwt, null);
        a.setAuthenticated(true);
        return a;
    }
}
