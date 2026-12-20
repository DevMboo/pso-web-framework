package com.pso.spring.security;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.pso.spring.autoconfigure.PsoProperties;
import com.sun.net.httpserver.HttpServer;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.security.oauth2.jwt.BadJwtException;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.jwt.JwtDecoder;

/**
 * Revocation list and RFC 7662 introspection after local validation: the shared revocation contract, file reload, a real local
 * introspection endpoint (active, inactive, timeout, 5xx, malformed), the failure policy and a cache bounded by the token's exp.
 */
class TokenChecksTests {

    @TempDir
    Path dir;

    private HttpServer server;
    private final AtomicReference<Answer> answer = new AtomicReference<>(new Answer(200, "{\"active\":true}", 0));
    private final List<Map<String, String>> calls = new CopyOnWriteArrayList<>();

    private record Answer(int status, String body, long delayMs) {
    }

    /** A clock the test moves by hand. */
    private static final class MovableClock extends Clock {
        private volatile Instant now = Instant.now();

        void advance(Duration d) {
            now = now.plus(d);
        }

        void set(Instant i) {
            now = i;
        }

        @Override
        public ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(ZoneId zone) {
            return this;
        }

        @Override
        public Instant instant() {
            return now;
        }
    }

    @BeforeEach
    void start() throws Exception {
        server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        server.setExecutor(java.util.concurrent.Executors.newCachedThreadPool());
        server.createContext("/oauth2/introspect", ex -> {
            Map<String, String> seen = new HashMap<>();
            seen.put("method", ex.getRequestMethod());
            seen.put("contentType", String.valueOf(ex.getRequestHeaders().getFirst("Content-Type")));
            seen.put("accept", String.valueOf(ex.getRequestHeaders().getFirst("Accept")));
            seen.put("authorization", String.valueOf(ex.getRequestHeaders().getFirst("Authorization")));
            seen.put("body", new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            calls.add(seen);
            Answer a = answer.get();
            try {
                if (a.delayMs() > 0) {
                    Thread.sleep(a.delayMs());
                }
                byte[] out = a.body().getBytes(StandardCharsets.UTF_8);
                ex.getResponseHeaders().add("Content-Type", "application/json");
                if (a.status() == 302) {
                    ex.getResponseHeaders().add("Location", "http://127.0.0.1:1/elsewhere");
                }
                ex.sendResponseHeaders(a.status(), out.length == 0 ? -1 : out.length);
                if (out.length > 0) {
                    ex.getResponseBody().write(out);
                }
            } catch (Exception ignored) {
                // the client gave up (timeout test)
            } finally {
                ex.close();
            }
        });
        server.start();
    }

    @AfterEach
    void stop() {
        server.stop(0);
    }

    private String url() {
        return "http://127.0.0.1:" + server.getAddress().getPort() + "/oauth2/introspect";
    }

    private PsoProperties.Jwt jwt() {
        PsoProperties.Jwt cfg = new PsoProperties.Jwt();
        cfg.setJwksUri("https://idp.example/jwks");
        cfg.setIssuer("https://idp.example");
        cfg.setAudience("pso-api");
        return cfg;
    }

    private PsoProperties.Jwt introspecting(String onFailure, Duration timeout) {
        PsoProperties.Jwt cfg = jwt();
        cfg.getIntrospection().setUri(url());
        cfg.getIntrospection().setClientId("pso api");
        cfg.getIntrospection().setClientSecret("s3cr3t:&=+");
        cfg.getIntrospection().setOnFailure(onFailure);
        cfg.getIntrospection().setTimeout(timeout);
        return cfg;
    }

    private static Jwt token(String value, String sub, String jti, Instant iat, Instant exp) {
        Jwt.Builder b = Jwt.withTokenValue(value).header("alg", "ES256").subject(sub).expiresAt(exp);
        if (jti != null) {
            b.jti(jti);
        }
        if (iat != null) {
            b.issuedAt(iat);
        }
        return b.build();
    }

    private static Jwt token(String value) {
        return token(value, "user-1", "j-" + value, Instant.now().minusSeconds(5), Instant.now().plusSeconds(300));
    }

    /** The decoder a service would use, with local validation replaced by a stub that accepts the prepared token. */
    private static JwtDecoder decoder(PsoTokenChecks checks, Jwt prepared) {
        return PsoJwtDecoderFactory.withChecks(t -> prepared, checks);
    }

    private static boolean accepted(PsoTokenChecks checks, Jwt t) {
        try {
            decoder(checks, t).decode(t.getTokenValue());
            return true;
        } catch (BadJwtException e) {
            return false;
        }
    }

    // ------------------------------------------------------------------ revocation

    @Test
    void everyCaseOfTheSharedRevocationFixtureGetsTheRecordedVerdictAndEveryInvalidFileIsRefused() throws Exception {
        Path file = List.of(Path.of("../../../support/fixtures/contracts/revocation/cases.json"), Path.of("../../support/fixtures/contracts/revocation/cases.json")).stream().filter(Files::exists).findFirst()
            .orElseThrow(() -> new AssertionError("support/fixtures/contracts/revocation/cases.json not found from " + Path.of("").toAbsolutePath()));
        JsonNode fixture = new ObjectMapper().readTree(Files.readString(file));
        PsoTokenChecks.RevocationList list = PsoTokenChecks.parse(new ObjectMapper().writeValueAsBytes(fixture.get("list")));
        assertThat(fixture.get("cases").size()).isGreaterThanOrEqualTo(12);
        for (JsonNode c : fixture.get("cases")) {
            JsonNode claims = c.get("claims");
            Instant iat = claims.has("iat") ? Instant.ofEpochSecond(claims.get("iat").asLong()) : null;
            assertThat(list.revoked(claims.has("jti") ? claims.get("jti").asText() : null, claims.get("sub").asText(), iat)).as(c.get("name").asText()).isEqualTo(c.get("revoked").asBoolean());
        }
        for (JsonNode c : fixture.get("invalid")) {
            assertThatThrownBy(() -> PsoTokenChecks.parse(c.get("content").asText().getBytes(StandardCharsets.UTF_8))).as(c.get("name").asText()).isInstanceOf(IllegalArgumentException.class);
        }
    }

    @Test
    void aRevocationFileIsReloadedOnChangeAndAnInvalidReplacementKeepsTheLastGoodList() throws Exception {
        Path list = dir.resolve("revoked.json");
        Files.writeString(list, "{\"jti\":[]}");
        MovableClock clock = new MovableClock();
        PsoProperties.Jwt cfg = jwt();
        cfg.getRevocation().setFile(list.toString());
        cfg.getRevocation().setReloadInterval(Duration.ofSeconds(1));
        assertThat(PsoTokenChecks.problems(cfg, true)).isEmpty();
        PsoTokenChecks checks = PsoTokenChecks.create(cfg, clock);
        Jwt t = token("tok-1");
        assertThat(accepted(checks, t)).isTrue();
        Files.writeString(list, "{\"jti\":[\"j-tok-1\"]}");
        Files.setLastModifiedTime(list, FileTime.from(Instant.now().plusSeconds(2)));
        assertThat(accepted(checks, t)).as("not before the reload interval").isTrue();
        clock.advance(Duration.ofSeconds(1));
        assertThat(accepted(checks, t)).as("reloaded").isFalse();
        Files.writeString(list, "{ not json");
        Files.setLastModifiedTime(list, FileTime.from(Instant.now().plusSeconds(4)));
        clock.advance(Duration.ofSeconds(1));
        assertThat(accepted(checks, t)).as("an invalid replacement is ignored").isFalse();
        Files.delete(list);
        clock.advance(Duration.ofSeconds(1));
        assertThat(accepted(checks, t)).as("a deleted file keeps the last good list").isFalse();
        Files.writeString(list, "{\"subjects\":[{\"sub\":\"user-1\",\"issuedBefore\":" + (Instant.now().getEpochSecond() + 60) + "}]}");
        clock.advance(Duration.ofSeconds(1));
        assertThat(accepted(checks, token("tok-2"))).as("subject + issued-before").isFalse();
        assertThat(checks.revoked.get()).isEqualTo(4);
    }

    @Test
    void startupRefusesAMissingOrInvalidRevocationFile() throws Exception {
        PsoProperties.Jwt cfg = jwt();
        cfg.getRevocation().setFile(dir.resolve("nope.json").toString());
        assertThatThrownBy(() -> PsoJwtDecoderFactory.create(cfg)).isInstanceOf(IllegalStateException.class).hasMessageContaining("pso.security.jwt.revocation.file");
        Path bad = dir.resolve("bad.json");
        Files.writeString(bad, "{\"users\":[]}");
        cfg.getRevocation().setFile(bad.toString());
        assertThatThrownBy(() -> PsoJwtDecoderFactory.create(cfg)).hasMessageContaining("unknown key \"users\"");
    }

    // ------------------------------------------------------------------ introspection

    @Test
    void anActiveTokenPassesTheRequestIsAnRfc7662PostWithClientAuthenticationAndInactiveIsRefused() throws Exception {
        PsoTokenChecks checks = PsoTokenChecks.create(introspecting("closed", Duration.ofSeconds(2)), Clock.systemUTC());
        Jwt t = token("aaa.bbb.ccc");
        assertThat(accepted(checks, t)).isTrue();
        assertThat(calls).hasSize(1);
        Map<String, String> call = calls.get(0);
        assertThat(call.get("method")).isEqualTo("POST");
        assertThat(call.get("contentType")).isEqualTo("application/x-www-form-urlencoded");
        assertThat(call.get("accept")).isEqualTo("application/json");
        assertThat(call.get("body")).isEqualTo("token=aaa.bbb.ccc&token_type_hint=access_token");
        assertThat(URLDecoder.decode(call.get("body").split("&")[0].substring(6), StandardCharsets.UTF_8)).isEqualTo("aaa.bbb.ccc");
        // RFC 6749 2.3.1: id and secret are form-encoded before Basic encoding
        assertThat(call.get("authorization")).isEqualTo("Basic " + Base64.getEncoder().encodeToString("pso+api:s3cr3t%3A%26%3D%2B".getBytes(StandardCharsets.UTF_8)));

        answer.set(new Answer(200, "{\"active\":false}", 0));
        assertThat(accepted(checks, token("ddd.eee.fff"))).isFalse();
        answer.set(new Answer(200, "{\"active\":true,\"sub\":\"someone-else\"}", 0));
        assertThat(accepted(checks, token("ggg.hhh.iii"))).as("the endpoint speaks of another subject").isFalse();
        // local validation comes first: a token the decoder rejects never reaches the endpoint
        int before = calls.size();
        JwtDecoder failing = PsoJwtDecoderFactory.withChecks(x -> { throw new BadJwtException("expired"); }, checks);
        assertThatThrownBy(() -> failing.decode("x.y.z")).isInstanceOf(BadJwtException.class);
        assertThat(calls).hasSize(before);
    }

    @Test
    void timeout5xxAndMalformedAnswersAreRefusedWhenClosedAndAcceptedWhenOpenButInactiveIsAlwaysRefused() {
        PsoTokenChecks closed = PsoTokenChecks.create(introspecting("closed", Duration.ofMillis(300)), Clock.systemUTC());
        PsoTokenChecks open = PsoTokenChecks.create(introspecting("open", Duration.ofMillis(300)), Clock.systemUTC());
        answer.set(new Answer(200, "{\"active\":true}", 1500));
        long t0 = System.nanoTime();
        assertThat(accepted(closed, token("t1"))).isFalse();
        assertThat(Duration.ofNanos(System.nanoTime() - t0)).as("the timeout bounds the wait").isLessThan(Duration.ofMillis(1200));
        assertThat(accepted(open, token("t2"))).isTrue();
        int n = 0;
        for (Answer a : List.of(new Answer(503, "{}", 0), new Answer(500, "{}", 0), new Answer(401, "{}", 0), new Answer(302, "", 0), new Answer(200, "<html>", 0),
            new Answer(200, "{\"active\":\"true\"}", 0), new Answer(200, "{\"active\":true,\"pad\":\"" + "x".repeat(70_000) + "\"}", 0))) {
            answer.set(a);
            assertThat(accepted(closed, token("c" + n))).as(a.status() + " " + a.body().substring(0, Math.min(20, a.body().length()))).isFalse();
            assertThat(accepted(open, token("o" + n++))).as(a.status() + " (open)").isTrue();
        }
        // failures are never cached
        answer.set(new Answer(503, "{}", 0));
        Jwt same = token("same");
        int before = calls.size();
        accepted(closed, same);
        accepted(closed, same);
        assertThat(calls.size()).isEqualTo(before + 2);
        answer.set(new Answer(200, "{\"active\":false}", 0));
        assertThat(accepted(open, token("inactive-open"))).as("open never accepts an inactive token").isFalse();
        assertThat(closed.failures.get()).isGreaterThanOrEqualTo(8);
    }

    @Test
    void resultsAreCachedNeverPastTheTokensExpAndTheCacheIsBounded() {
        MovableClock clock = new MovableClock();
        PsoProperties.Jwt cfg = introspecting("closed", Duration.ofSeconds(2));
        cfg.getIntrospection().setCacheTtl(Duration.ofHours(1));
        PsoTokenChecks checks = PsoTokenChecks.create(cfg, clock);
        Instant exp = clock.instant().plusSeconds(120);
        Jwt t = token("cached", "user-1", "c1", clock.instant(), exp);
        assertThat(accepted(checks, t)).isTrue();
        assertThat(accepted(checks, t)).isTrue();
        assertThat(calls).as("the second verification is served from the cache").hasSize(1);
        clock.set(exp.plusMillis(1)); // past the token's exp although the TTL is an hour
        answer.set(new Answer(200, "{\"active\":false}", 0));
        Jwt later = token("cached", "user-1", "c1", exp.minusSeconds(120), exp.plusSeconds(3600));
        assertThat(accepted(checks, later)).as("the endpoint is asked again once the cached token's exp has passed").isFalse();
        assertThat(calls).hasSize(2);
        assertThat(accepted(checks, later)).isFalse();
        assertThat(calls).as("inactive results are cached too").hasSize(2);

        long t0 = 1_800_000_000_000L;
        assertThat(PsoTokenChecks.cacheUntil(t0, Duration.ofSeconds(60), Instant.ofEpochMilli(t0).plusSeconds(3600), null)).isEqualTo(t0 + 60_000);
        assertThat(PsoTokenChecks.cacheUntil(t0, Duration.ofHours(1), Instant.ofEpochMilli(t0).plusSeconds(30), null)).isEqualTo(t0 + 30_000);
        assertThat(PsoTokenChecks.cacheUntil(t0, Duration.ofHours(1), Instant.ofEpochMilli(t0).plusSeconds(300), t0 / 1000 + 10)).isEqualTo(t0 + 10_000);
        PsoTokenChecks.Cache cache = new PsoTokenChecks.Cache(3);
        for (int i = 0; i < 5; i++) {
            cache.put("k" + i, true, t0 + 1000, t0);
        }
        assertThat(cache.size()).isEqualTo(3);
        assertThat(cache.get("k0", t0)).as("oldest evicted first").isNull();
        assertThat(cache.get("k4", t0)).isTrue();
        assertThat(cache.get("k4", t0 + 1000)).as("never served at or after its expiry").isNull();
    }

    // ------------------------------------------------------------------ configuration

    @Test
    void invalidIntrospectionSettingsStopStartupWithoutEchoingTheSecret() throws Exception {
        String secret = "VERY-SECRET-CLIENT-VALUE";
        java.util.function.Function<java.util.function.Consumer<PsoProperties.Introspection>, List<String>> problems = edit -> {
            PsoProperties.Jwt cfg = jwt();
            cfg.getIntrospection().setUri("https://idp.example/oauth2/introspect");
            cfg.getIntrospection().setClientId("api");
            cfg.getIntrospection().setClientSecret(secret);
            edit.accept(cfg.getIntrospection());
            return PsoTokenChecks.problems(cfg, true);
        };
        assertThat(problems.apply(i -> { })).isEmpty();
        assertThat(problems.apply(i -> i.setUri("http://idp.example/i"))).singleElement().asString().contains("must use https");
        assertThat(problems.apply(i -> i.setUri("http://127.0.0.1:9/i"))).as("loopback http in prod").singleElement().asString().contains("prod profile");
        assertThat(problems.apply(i -> i.setUri("https://10.0.0.5/i"))).singleElement().asString().contains("private-hosts");
        assertThat(problems.apply(i -> { i.setUri("https://10.0.0.5:8443/i"); i.setPrivateHosts(List.of("10.0.0.5:8443")); })).isEmpty();
        assertThat(problems.apply(i -> i.setUri("https://api:" + secret + "@idp.example/i"))).singleElement().asString().contains("credentials");
        assertThat(problems.apply(i -> i.setClientId(""))).singleElement().asString().contains("client-id");
        assertThat(problems.apply(i -> i.setClientSecret(null))).singleElement().asString().contains("client-secret");
        Path f = dir.resolve("secret");
        Files.writeString(f, secret + "\n");
        assertThat(problems.apply(i -> i.setClientSecretFile(f.toString()))).singleElement().asString().contains("both set");
        assertThat(problems.apply(i -> { i.setClientSecret(null); i.setClientSecretFile(f.toString()); })).isEmpty();
        assertThat(PsoTokenChecks.readSecretFile(f.toString())).isEqualTo(secret);
        assertThat(problems.apply(i -> i.setOnFailure("maybe"))).singleElement().asString().contains("on-failure");
        assertThat(problems.apply(i -> i.setTimeout(Duration.ofSeconds(60)))).singleElement().asString().contains("timeout");
        assertThat(problems.apply(i -> i.setCacheMaxEntries(0))).singleElement().asString().contains("cache-max-entries");
        PsoProperties.Jwt cfg = jwt();
        cfg.getIntrospection().setClientId("api");
        assertThat(PsoTokenChecks.problems(cfg, false)).singleElement().asString().contains("has no effect");
        List<String> all = new ArrayList<>();
        for (String uri : List.of("http://idp.example/i", "https://api:" + secret + "@idp.example/i")) {
            all.addAll(problems.apply(i -> i.setUri(uri)));
        }
        PsoProperties.Jwt bad = jwt();
        bad.getIntrospection().setUri("http://idp.example/i");
        bad.getIntrospection().setClientSecret(secret);
        assertThatThrownBy(() -> PsoJwtDecoderFactory.create(bad)).isInstanceOf(IllegalStateException.class).message().doesNotContain(secret);
        assertThat(String.join("\n", all)).doesNotContain(secret);
        assertThat(bad.getIntrospection().toString()).doesNotContain(secret);
        AtomicInteger unused = new AtomicInteger();
        assertThat(unused.get()).isZero();
    }
}
