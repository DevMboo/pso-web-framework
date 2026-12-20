package com.pso.spring.security;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.pso.spring.autoconfigure.PsoProperties;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URLEncoder;
import java.net.UnknownHostException;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.security.oauth2.jwt.Jwt;

/**
 * Checks that run after a JWT was validated locally: a revocation list ({@code pso.security.jwt.revocation.file}) and RFC 7662 token
 * introspection ({@code pso.security.jwt.introspection.*}). Both are opt-in. A refused token is an ordinary 401 for the client; the
 * reason (revoked, inactive, introspection_unavailable) is logged only. Same contract as the orchestrator and the native SDKs
 * (support/fixtures/contracts/revocation/cases.json).
 */
final class PsoTokenChecks {

    private static final Logger log = LoggerFactory.getLogger(PsoTokenChecks.class);
    private static final ObjectMapper JSON = new ObjectMapper();
    static final int MAX_FILE_BYTES = 4 * 1024 * 1024;
    static final int MAX_JTI = 100_000;
    static final int MAX_SUBJECTS = 10_000;
    static final int MAX_LENGTH = 512;
    static final int MAX_RESPONSE_BYTES = 65_536;
    private static final Pattern RFC3339 = Pattern.compile("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$", Pattern.CASE_INSENSITIVE);
    private static final Pattern HOST_PORT = Pattern.compile("^(\\[[0-9a-f:]+\\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?):\\d{1,5}$");

    // ------------------------------------------------------------------ revocation list

    record RevocationList(Set<String> jti, Map<String, Long> subjects) {
        static final RevocationList EMPTY = new RevocationList(Set.of(), Map.of());

        /** The shared verdict: a listed jti, or a listed subject whose token has no iat or was issued strictly before the cut-off. */
        boolean revoked(String jtiValue, String sub, Instant iat) {
            if (jtiValue != null && jti.contains(jtiValue)) {
                return true;
            }
            if (sub != null) {
                Long cut = subjects.get(sub);
                if (cut != null) {
                    return iat == null || iat.getEpochSecond() < cut;
                }
            }
            return false;
        }
    }

    /** Strict parsing: {"jti":[..], "subjects":[{"sub","issuedBefore"}]}; anything else is refused with a message naming the problem. */
    static RevocationList parse(byte[] bytes) {
        if (bytes.length > MAX_FILE_BYTES) {
            throw new IllegalArgumentException("the revocation file is larger than " + MAX_FILE_BYTES + " bytes");
        }
        JsonNode root;
        try {
            root = JSON.readTree(bytes);
        } catch (IOException e) {
            throw new IllegalArgumentException("the revocation file is not valid JSON");
        }
        if (root == null || !root.isObject()) {
            throw new IllegalArgumentException("the revocation file must be a JSON object");
        }
        for (Iterator<String> it = root.fieldNames(); it.hasNext();) {
            String k = it.next();
            if (!k.equals("jti") && !k.equals("subjects")) {
                throw new IllegalArgumentException("unknown key \"" + clip(k) + "\" (only \"jti\" and \"subjects\" are allowed)");
            }
        }
        Set<String> jti = new HashSet<>();
        JsonNode j = root.get("jti");
        if (j != null) {
            if (!j.isArray()) {
                throw new IllegalArgumentException("\"jti\" must be a list of strings");
            }
            if (j.size() > MAX_JTI) {
                throw new IllegalArgumentException("\"jti\" has more than " + MAX_JTI + " entries");
            }
            for (JsonNode x : j) {
                jti.add(str(x, "every jti"));
            }
        }
        Map<String, Long> subjects = new HashMap<>();
        JsonNode s = root.get("subjects");
        if (s != null) {
            if (!s.isArray()) {
                throw new IllegalArgumentException("\"subjects\" must be a list");
            }
            if (s.size() > MAX_SUBJECTS) {
                throw new IllegalArgumentException("\"subjects\" has more than " + MAX_SUBJECTS + " entries");
            }
            for (JsonNode e : s) {
                if (!e.isObject()) {
                    throw new IllegalArgumentException("every subject entry must be an object");
                }
                for (Iterator<String> it = e.fieldNames(); it.hasNext();) {
                    String k = it.next();
                    if (!k.equals("sub") && !k.equals("issuedBefore")) {
                        throw new IllegalArgumentException("unknown key \"" + clip(k) + "\" in a subject entry (only \"sub\" and \"issuedBefore\")");
                    }
                }
                String sub = str(e.get("sub"), "every subject entry's sub");
                Long cut = epochSeconds(e.get("issuedBefore"));
                if (cut == null) {
                    throw new IllegalArgumentException("the issuedBefore of subject entries must be epoch seconds or an RFC 3339 time with a zone");
                }
                subjects.merge(sub, cut, Math::max);
            }
        }
        return new RevocationList(Set.copyOf(jti), Map.copyOf(subjects));
    }

    private static String str(JsonNode x, String what) {
        if (x == null || !x.isTextual() || x.asText().isEmpty() || x.asText().length() > MAX_LENGTH) {
            throw new IllegalArgumentException(what + " must be a non-empty string of at most " + MAX_LENGTH + " characters");
        }
        return x.asText();
    }

    private static Long epochSeconds(JsonNode x) {
        if (x == null) {
            return null;
        }
        if (x.isIntegralNumber()) {
            return x.asLong() >= 0 ? x.asLong() : null;
        }
        if (x.isTextual() && RFC3339.matcher(x.asText()).matches()) {
            try {
                return OffsetDateTime.parse(x.asText().toUpperCase(Locale.ROOT)).toEpochSecond();
            } catch (DateTimeParseException e) {
                return null;
            }
        }
        return null;
    }

    private static String clip(String s) {
        return s.length() > 40 ? s.substring(0, 40) : s;
    }

    /**
     * The revocation file, reloaded when its modification time or size changes (checked at most once per interval). A replacement
     * that cannot be read or is invalid is ignored: the last good list keeps applying and a warning is logged.
     */
    static final class RevocationFile {
        private final Path file;
        private final long intervalMs;
        private final Clock clock;
        private volatile RevocationList list = RevocationList.EMPTY;
        private String stamp = "";
        private String rejected = "";
        private long checkedAt;

        RevocationFile(Path file, Duration interval, Clock clock) {
            this.file = file;
            this.intervalMs = interval.toMillis();
            this.clock = clock;
        }

        /** Start-up: the file must exist and be valid. */
        void init() {
            try {
                String s = stampOf();
                list = parse(Files.readAllBytes(file));
                stamp = s;
                checkedAt = clock.millis();
            } catch (IOException | IllegalArgumentException e) {
                throw new IllegalStateException("pso.security.jwt.revocation.file: the revocation file is missing, unreadable or invalid ("
                    + (e instanceof IllegalArgumentException ? e.getMessage() : e.getClass().getSimpleName()) + "): " + file);
            }
        }

        private String stampOf() throws IOException {
            if (!Files.isRegularFile(file)) {
                throw new IOException("not a regular file");
            }
            return Files.getLastModifiedTime(file).toMillis() + ":" + Files.size(file);
        }

        synchronized RevocationList current() {
            long now = clock.millis();
            if (now - checkedAt >= intervalMs) {
                checkedAt = now;
                String s = "";
                try {
                    s = stampOf();
                } catch (IOException e) {
                    if (!rejected.equals("missing")) {
                        rejected = "missing";
                        log.warn("the revocation file cannot be read: the last loaded list stays in force");
                    }
                }
                if (!s.isEmpty() && !s.equals(stamp) && !s.equals(rejected)) {
                    try {
                        list = parse(Files.readAllBytes(file));
                        stamp = s;
                        rejected = "";
                    } catch (IOException | IllegalArgumentException e) {
                        rejected = s;
                        log.warn("the changed revocation file was rejected ({}): the last loaded list stays in force",
                            e instanceof IllegalArgumentException ? e.getMessage() : e.getClass().getSimpleName());
                    }
                }
            }
            return list;
        }
    }

    // ------------------------------------------------------------------ introspection

    sealed interface Verdict permits Active, Inactive, Failure {
    }

    record Active(Long exp, String sub) implements Verdict {
    }

    record Inactive() implements Verdict {
    }

    record Failure(String code) implements Verdict {
    }

    record Settings(URI uri, String clientId, String clientSecret, Duration timeout, Duration cacheTtl, Duration negativeCacheTtl, int cacheMaxEntries,
                    boolean failOpen, String caFile, boolean approved) {
        @Override
        public String toString() {
            return "Settings[uri=" + uri + ", clientId=" + clientId + ", clientSecret=(set)]";
        }
    }

    /** The time (ms since epoch) a result may be served until: the smallest of the configured TTL, the token's exp and the response's exp. */
    static long cacheUntil(long now, Duration ttl, Instant tokenExp, Long responseExp) {
        long until = now + ttl.toMillis();
        if (tokenExp != null) {
            until = Math.min(until, tokenExp.toEpochMilli());
        }
        if (responseExp != null) {
            until = Math.min(until, responseExp * 1000);
        }
        return until;
    }

    /** Bounded cache keyed by the SHA-256 of the token; an entry is never served at or after its expiry. */
    static final class Cache {
        private record Entry(boolean active, long expiresAt) {
        }

        private final LinkedHashMap<String, Entry> map = new LinkedHashMap<>();
        private final int max;

        Cache(int max) {
            this.max = max;
        }

        synchronized Boolean get(String key, long now) {
            Entry e = map.get(key);
            if (e == null) {
                return null;
            }
            if (e.expiresAt <= now) {
                map.remove(key);
                return null;
            }
            return e.active;
        }

        synchronized void put(String key, boolean active, long expiresAt, long now) {
            if (expiresAt <= now) {
                return;
            }
            map.remove(key);
            if (map.size() >= max) {
                map.values().removeIf(e -> e.expiresAt <= now);
                Iterator<String> oldest = map.keySet().iterator();
                while (map.size() >= max && oldest.hasNext()) {
                    oldest.next();
                    oldest.remove();
                }
            }
            map.put(key, new Entry(active, expiresAt));
        }

        synchronized int size() {
            return map.size();
        }
    }

    static Verdict introspect(HttpClient http, Settings s, String token) {
        if (!s.approved()) {
            try {
                for (InetAddress a : InetAddress.getAllByName(s.uri().getHost())) {
                    if (JwksAccessPolicy.blocked(a)) {
                        return new Failure("blocked_address");
                    }
                }
            } catch (UnknownHostException e) {
                return new Failure("dns");
            }
        }
        String body = "token=" + form(token) + "&token_type_hint=access_token";
        String basic = Base64.getEncoder().encodeToString((form(s.clientId()) + ":" + form(s.clientSecret())).getBytes(StandardCharsets.UTF_8));
        HttpRequest req = HttpRequest.newBuilder(s.uri()).timeout(s.timeout())
            .header("Content-Type", "application/x-www-form-urlencoded").header("Accept", "application/json").header("Authorization", "Basic " + basic)
            .POST(HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8)).build();
        CompletableFuture<Verdict> f = http.sendAsync(req, HttpResponse.BodyHandlers.ofInputStream()).thenApply(PsoTokenChecks::verdictOf);
        try {
            return f.get(s.timeout().toMillis(), TimeUnit.MILLISECONDS);
        } catch (TimeoutException e) {
            f.cancel(true);
            return new Failure("timeout");
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return new Failure("interrupted");
        } catch (ExecutionException e) {
            Throwable c = e.getCause();
            return new Failure(c instanceof java.net.http.HttpTimeoutException ? "timeout" : c instanceof javax.net.ssl.SSLException ? "tls" : "network");
        }
    }

    private static Verdict verdictOf(HttpResponse<InputStream> res) {
        try (InputStream in = res.body()) {
            if (res.statusCode() != 200) {
                return new Failure(res.statusCode() >= 300 && res.statusCode() < 400 ? "redirect" : "status_" + res.statusCode());
            }
            byte[] bytes = in.readNBytes(MAX_RESPONSE_BYTES + 1);
            if (bytes.length > MAX_RESPONSE_BYTES) {
                return new Failure("too_large");
            }
            JsonNode o;
            try {
                o = JSON.readTree(bytes);
            } catch (IOException e) {
                return new Failure("invalid_response");
            }
            if (o == null || !o.isObject() || o.get("active") == null || !o.get("active").isBoolean()) {
                return new Failure("invalid_response");
            }
            if (!o.get("active").booleanValue()) {
                return new Inactive();
            }
            JsonNode exp = o.get("exp");
            JsonNode sub = o.get("sub");
            return new Active(exp != null && exp.isNumber() ? exp.asLong() : null, sub != null && sub.isTextual() ? sub.asText() : null);
        } catch (IOException e) {
            return new Failure("network");
        }
    }

    private static String form(String s) {
        return URLEncoder.encode(s, StandardCharsets.UTF_8);
    }

    static String sha256(String token) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(token.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    // ------------------------------------------------------------------ configuration

    /** Problems of the introspection and revocation settings. Messages name the property, never the client secret. */
    static List<String> problems(PsoProperties.Jwt cfg, boolean production) {
        List<String> out = new ArrayList<>();
        PsoProperties.Introspection i = cfg.getIntrospection();
        PsoProperties.Revocation r = cfg.getRevocation();
        String I = "pso.security.jwt.introspection.";
        if (r.isEnabled()) {
            Duration d = r.getReloadInterval();
            if (d == null || d.toMillis() < 1000 || d.toSeconds() > 300) {
                out.add("pso.security.jwt.revocation.reload-interval must be between 1 second and 5 minutes");
            }
            try {
                Path f = Path.of(r.getFile());
                if (!Files.isRegularFile(f)) {
                    out.add("pso.security.jwt.revocation.file: the revocation file is missing or not a regular file: " + r.getFile());
                } else {
                    parse(Files.readAllBytes(f));
                }
            } catch (IllegalArgumentException e) {
                out.add("pso.security.jwt.revocation.file: the revocation file is invalid: " + e.getMessage());
            } catch (IOException e) {
                out.add("pso.security.jwt.revocation.file: the revocation file cannot be read: " + r.getFile());
            }
        }
        if (!i.isEnabled()) {
            if (!blank(i.getClientId()) || !blank(i.getClientSecret()) || !blank(i.getClientSecretFile()) || !blank(i.getCaFile()) || !i.getPrivateHosts().isEmpty()) {
                out.add(I + "* has no effect without " + I + "uri (PSO_JWT_INTROSPECTION_URI)");
            }
            return out;
        }
        URI u = null;
        try {
            u = new URI(i.getUri());
        } catch (URISyntaxException e) {
            out.add(I + "uri: not a valid URL");
        }
        if (u != null) {
            if (u.getHost() == null || u.getScheme() == null) {
                out.add(I + "uri: must be an absolute URL");
            } else if (u.getUserInfo() != null) {
                out.add(I + "uri: credentials in the URL are not allowed (use client-id and the client secret)");
            } else {
                boolean loopback = isLoopback(u.getHost());
                if (!u.getScheme().equals("https") && !(u.getScheme().equals("http") && loopback && !production)) {
                    out.add(I + "uri: " + (u.getScheme().equals("http") && loopback ? "http to loopback is a development-only exception and is refused in the prod profile" : "must use https"));
                } else if (!approved(u, i.getPrivateHosts())) {
                    try {
                        for (InetAddress a : InetAddress.getAllByName(u.getHost())) {
                            if (JwksAccessPolicy.blocked(a)) {
                                out.add(I + "uri: the introspection host is, or resolves to, a private, link-local, metadata or otherwise blocked address (approve it explicitly: "
                                    + I + "private-hosts (PSO_JWT_INTROSPECTION_PRIVATE_HOSTS) = host:port)");
                                break;
                            }
                        }
                    } catch (UnknownHostException e) {
                        // not resolvable now: every request checks again
                    }
                }
            }
        }
        for (String h : i.getPrivateHosts()) {
            if (!h.isBlank() && !HOST_PORT.matcher(h.trim().toLowerCase(Locale.ROOT)).matches()) {
                out.add(I + "private-hosts: \"" + clip(h) + "\" is not host:port (the port is required; wildcards, schemes and paths are not accepted)");
            }
        }
        if (blank(i.getClientId()) || i.getClientId().length() > 256) {
            out.add(I + "client-id is required (PSO_JWT_INTROSPECTION_CLIENT_ID), at most 256 characters");
        }
        if (!blank(i.getClientSecret()) && !blank(i.getClientSecretFile())) {
            out.add(I + "client-secret and client-secret-file are both set: configure the client secret once");
        } else if (blank(i.getClientSecret()) && blank(i.getClientSecretFile())) {
            out.add(I + "client-secret (${PSO_JWT_INTROSPECTION_CLIENT_SECRET}) or client-secret-file is required");
        } else if (!blank(i.getClientSecretFile()) && readSecretFile(i.getClientSecretFile()) == null) {
            out.add(I + "client-secret-file is missing, unreadable, empty or larger than 4 KiB: " + i.getClientSecretFile());
        }
        if (!blank(i.getCaFile())) {
            String pem = null;
            try {
                pem = Files.readString(Path.of(i.getCaFile()));
            } catch (IOException | RuntimeException e) {
                // reported below
            }
            if (pem == null || !pem.contains("-----BEGIN CERTIFICATE-----") || pem.contains("PRIVATE KEY")) {
                out.add(I + "ca-file is missing, unreadable, holds no PEM certificate or holds a private key: " + i.getCaFile());
            }
        }
        if (i.getTimeout() == null || i.getTimeout().toMillis() < 100 || i.getTimeout().toMillis() > 10_000) {
            out.add(I + "timeout must be between 100ms and 10s");
        }
        for (Map.Entry<String, Duration> e : Map.of("cache-ttl", nz(i.getCacheTtl()), "negative-cache-ttl", nz(i.getNegativeCacheTtl())).entrySet()) {
            if (e.getValue().isNegative() || e.getValue().toSeconds() > 3600) {
                out.add(I + e.getKey() + " must be between 0 and 1 hour");
            }
        }
        if (i.getCacheMaxEntries() < 1 || i.getCacheMaxEntries() > 100_000) {
            out.add(I + "cache-max-entries must be between 1 and 100000");
        }
        if (!"closed".equals(i.getOnFailure()) && !"open".equals(i.getOnFailure())) {
            out.add(I + "on-failure must be closed or open");
        }
        return out;
    }

    private static Duration nz(Duration d) {
        return d == null ? Duration.ofSeconds(-1) : d;
    }

    static boolean approved(URI u, List<String> privateHosts) {
        if (!"https".equals(u.getScheme())) {
            return false;
        }
        String self = u.getHost().toLowerCase(Locale.ROOT) + ":" + (u.getPort() == -1 ? 443 : u.getPort());
        return privateHosts.stream().anyMatch(h -> h.trim().toLowerCase(Locale.ROOT).equals(self));
    }

    private static boolean isLoopback(String host) {
        String h = host.replaceAll("^\\[|\\]$", "").toLowerCase(Locale.ROOT);
        return h.equals("localhost") || h.equals("::1") || h.startsWith("127.");
    }

    static String readSecretFile(String file) {
        try {
            Path p = Path.of(file);
            if (!Files.isRegularFile(p) || Files.size(p) > 4096) {
                return null;
            }
            String s = Files.readString(p).strip();
            return s.isEmpty() ? null : s;
        } catch (IOException | RuntimeException e) {
            return null;
        }
    }

    private static boolean blank(String s) {
        return s == null || s.isBlank();
    }

    // ------------------------------------------------------------------ the checks together

    private final RevocationFile revocation;
    private final Settings introspection;
    private final HttpClient http;
    private final Cache cache;
    private final Clock clock;
    final AtomicLong revoked = new AtomicLong();
    final AtomicLong inactive = new AtomicLong();
    final AtomicLong failures = new AtomicLong();
    final AtomicLong calls = new AtomicLong();

    PsoTokenChecks(RevocationFile revocation, Settings introspection, HttpClient http, Clock clock) {
        this.revocation = revocation;
        this.introspection = introspection;
        this.http = http;
        this.clock = clock;
        this.cache = introspection == null ? null : new Cache(introspection.cacheMaxEntries());
    }

    /** Builds the checks from validated settings ({@link #problems} returned nothing), or null when neither is configured. */
    static PsoTokenChecks create(PsoProperties.Jwt cfg, Clock clock) {
        PsoProperties.Introspection i = cfg.getIntrospection();
        PsoProperties.Revocation r = cfg.getRevocation();
        if (!i.isEnabled() && !r.isEnabled()) {
            return null;
        }
        RevocationFile file = null;
        if (r.isEnabled()) {
            file = new RevocationFile(Path.of(r.getFile()), r.getReloadInterval(), clock);
            file.init();
        }
        Settings s = null;
        HttpClient http = null;
        if (i.isEnabled()) {
            URI u = URI.create(i.getUri());
            String secret = blank(i.getClientSecretFile()) ? i.getClientSecret() : readSecretFile(i.getClientSecretFile());
            s = new Settings(u, i.getClientId(), secret, i.getTimeout(), i.getCacheTtl(), i.getNegativeCacheTtl(), i.getCacheMaxEntries(), "open".equals(i.getOnFailure()),
                blank(i.getCaFile()) ? null : i.getCaFile(), approved(u, i.getPrivateHosts()));
            HttpClient.Builder b = HttpClient.newBuilder().connectTimeout(i.getTimeout()).followRedirects(HttpClient.Redirect.NEVER);
            if (s.caFile() != null) {
                b.sslContext(PsoJwtDecoderFactory.sslContext(s.caFile(), "pso.security.jwt.introspection.ca-file"));
            }
            http = b.build();
        }
        return new PsoTokenChecks(file, s, http, clock);
    }

    /** null = accepted; otherwise the (log-only) reason the token is refused. */
    String check(String token, Jwt jwt) {
        if (revocation != null && revocation.current().revoked(jwt.getId(), jwt.getSubject(), jwt.getIssuedAt())) {
            revoked.incrementAndGet();
            return "revoked";
        }
        if (introspection == null) {
            return null;
        }
        String key = sha256(token);
        Boolean hit = cache.get(key, clock.millis());
        if (hit != null) {
            if (hit) {
                return null;
            }
            inactive.incrementAndGet();
            return "inactive";
        }
        calls.incrementAndGet();
        Verdict v = introspect(http, introspection, token);
        long now = clock.millis();
        if (v instanceof Active a) {
            if (a.sub() != null && !a.sub().equals(jwt.getSubject())) {
                inactive.incrementAndGet();
                return "inactive";
            }
            cache.put(key, true, cacheUntil(now, introspection.cacheTtl(), jwt.getExpiresAt(), a.exp()), now);
            return null;
        }
        if (v instanceof Inactive) {
            cache.put(key, false, cacheUntil(now, introspection.negativeCacheTtl(), jwt.getExpiresAt(), null), now);
            inactive.incrementAndGet();
            return "inactive";
        }
        failures.incrementAndGet();
        log.warn("token introspection failed ({}; on-failure: {})", ((Failure) v).code(), introspection.failOpen() ? "open" : "closed");
        return introspection.failOpen() ? null : "introspection_unavailable";
    }

    int cached() {
        return cache == null ? 0 : cache.size();
    }
}
