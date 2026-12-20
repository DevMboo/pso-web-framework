package com.pso.spring.http;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.pso.spring.autoconfigure.PsoProperties;
import java.io.IOException;
import java.io.InputStream;
import java.net.Inet4Address;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.URI;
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
import java.util.ArrayList;
import java.util.Base64;
import java.util.HexFormat;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.StringJoiner;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.regex.Pattern;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;

/**
 * Service credentials for outbound calls: OAuth 2.0 client credentials (RFC 6749 §4.4) and token exchange (RFC 8693).
 *
 * <p>The service authenticates itself to the identity provider with its client id and secret ({@code pso.http.client.oauth}) and
 * obtains a token for a remote service configured with {@code auth.mode}: on its own behalf ({@code client-credentials}) or, for the
 * caller, by exchanging the caller's verified token for one meant for that service ({@code token-exchange}). The endpoint is reached
 * like the JWKS and introspection endpoints: https (loopback http outside the prod profile only), no credentials in the URL, private
 * addresses only when approved, no redirects, bounded time and size.
 *
 * <p>Tokens are cached by the SHA-256 of their request (never by a raw token) until {@code expires_in} minus {@code refresh-skew}, so
 * they are renewed before they expire; concurrent calls share one request; failures are not cached; an expired token is never used.
 * Neither the client secret nor any token is ever logged or part of a message.
 */
public final class ServiceTokens {

    public static final String TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";
    public static final String ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final int MAX_RESPONSE_BYTES = 65_536;
    private static final Pattern SCOPE = Pattern.compile("^[\\x21\\x23-\\x5b\\x5d-\\x7e]+( [\\x21\\x23-\\x5b\\x5d-\\x7e]+)*$");
    private static final Pattern HOST_PORT = Pattern.compile("^(\\[[0-9a-f:]+\\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?):\\d{1,5}$");
    private static final Pattern TOKEN = Pattern.compile("^[\\x21-\\x7e]{1,16384}$");
    private static final Pattern OAUTH_ERROR = Pattern.compile("^[A-Za-z0-9_.-]{1,64}$");

    /** Why a token could not be obtained. {@code code} and {@code oauthError} are safe to log. */
    public static final class TokenException extends RuntimeException {
        private final String code;
        private final String oauthError;

        TokenException(String code, String oauthError) {
            super("the service token could not be obtained (" + code + (oauthError == null ? "" : ", " + oauthError) + ")", null, false, false);
            this.code = code;
            this.oauthError = oauthError;
        }

        public String code() { return code; }
        public String oauthError() { return oauthError; }
    }

    record Settings(URI uri, String clientId, String clientSecret, boolean post, Duration timeout, Duration skew, int maxEntries, String caFile, boolean approved) {
        @Override public String toString() { return "Settings[uri=" + uri.getHost() + uri.getPath() + ", clientId=" + clientId + ", clientSecret=(set)]"; }
    }

    private record Entry(String token, long usableUntil) { }

    private final Settings s;
    private final HttpClient http;
    private final Clock clock;
    private final Map<String, Entry> cache = new LinkedHashMap<>();
    private final ConcurrentHashMap<String, CompletableFuture<String>> inflight = new ConcurrentHashMap<>();
    final java.util.concurrent.atomic.AtomicInteger requests = new java.util.concurrent.atomic.AtomicInteger();

    ServiceTokens(Settings s, Clock clock) {
        this.s = s;
        this.clock = clock;
        HttpClient.Builder b = HttpClient.newBuilder().connectTimeout(s.timeout()).followRedirects(HttpClient.Redirect.NEVER);
        if (s.caFile() != null) {
            try {
                TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
                tmf.init(PemMaterial.trustStore(s.caFile()));
                SSLContext ctx = SSLContext.getInstance("TLS");
                ctx.init(null, tmf.getTrustManagers(), null);
                b.sslContext(ctx);
            } catch (Exception e) {
                throw new IllegalStateException("pso.http.client.oauth.ca-file could not be loaded (" + e.getClass().getSimpleName() + ")");
            }
        }
        this.http = b.build();
    }

    // ------------------------------------------------------------------ configuration

    /**
     * The OAuth client, or null when no service uses {@code auth} and no token endpoint is configured. Problems are added to
     * {@code out}; messages name the property, never the secret.
     *
     * @param literalSecret the client secret was written as a literal in a configuration file (refused: environment placeholder or file)
     */
    static Settings settings(PsoProperties.Client client, boolean production, boolean literalSecret, List<String> out) {
        PsoProperties.OAuthClient o = client.getOauth();
        final String p = "pso.http.client.oauth.";
        List<String> withAuth = new ArrayList<>();
        client.getServices().forEach((name, r) -> { if (!"none".equals(mode(r))) { withAuth.add(name); } });
        if (blank(o.getTokenUri())) {
            if (!withAuth.isEmpty()) {
                out.add("pso.http.client.services." + String.join(", ", withAuth) + ": auth.mode needs " + p + "token-uri (PSO_OAUTH_TOKEN_URI)");
            }
            return null;
        }
        int before = out.size();
        URI uri = null;
        try {
            uri = new URI(o.getTokenUri());
        } catch (Exception e) {
            out.add(p + "token-uri is not a valid URL");
        }
        boolean approved = false;
        if (uri != null) {
            String host = uri.getHost();
            boolean loopback = host != null && isLoopback(host);
            for (String a : o.getPrivateHosts()) {
                if (!HOST_PORT.matcher(a.trim().toLowerCase(Locale.ROOT)).matches()) {
                    out.add(p + "private-hosts: \"" + a.substring(0, Math.min(80, a.length())) + "\" is not host:port (the port is required)");
                }
            }
            if (host == null || uri.getScheme() == null) {
                out.add(p + "token-uri must be an absolute URL");
            } else if (uri.getRawUserInfo() != null) {
                out.add(p + "token-uri: credentials in the URL are not allowed (use the client id and the client secret)");
            } else if (uri.getRawFragment() != null) {
                out.add(p + "token-uri: a fragment is not allowed");
            } else if (!uri.getScheme().equals("https") && !(uri.getScheme().equals("http") && loopback && !production)) {
                out.add(p + "token-uri: " + (uri.getScheme().equals("http") && loopback ? "http to loopback is a development-only exception and is refused in the prod profile" : "the token endpoint must use https"));
            } else {
                String self = host.toLowerCase(Locale.ROOT) + ":" + (uri.getPort() == -1 ? 443 : uri.getPort());
                approved = "https".equals(uri.getScheme()) && o.getPrivateHosts().stream().anyMatch(h -> h.trim().toLowerCase(Locale.ROOT).equals(self));
                String literal = host.replaceAll("^\\[|\\]$", "");
                if (!approved && isIpLiteral(literal)) {
                    try {
                        if (blocked(InetAddress.getByName(literal))) {
                            out.add(p + "token-uri: the host is a private, link-local, metadata or otherwise blocked address (approve a private identity provider explicitly: " + p + "private-hosts = host:port)");
                        }
                    } catch (UnknownHostException e) {
                        out.add(p + "token-uri is not a valid URL");
                    }
                }
                if (isIpLiteral(literal) && literal.startsWith("169.254.")) {
                    out.add(p + "token-uri: the metadata and link-local range is never an identity provider");
                }
            }
        }
        if (blank(o.getClientId()) || o.getClientId().length() > 256) {
            out.add(p + "client-id is required (PSO_OAUTH_CLIENT_ID), at most 256 characters");
        }
        String secret = null;
        if (!blank(o.getClientSecret()) && !blank(o.getClientSecretFile())) {
            out.add(p + "client-secret and client-secret-file are both set: configure the client secret once");
        } else if (!blank(o.getClientSecret()) && literalSecret) {
            out.add(p + "client-secret is written as a literal in a configuration file: use ${PSO_OAUTH_CLIENT_SECRET} or client-secret-file");
        } else if (!blank(o.getClientSecretFile())) {
            secret = readSecretFile(o.getClientSecretFile());
            if (secret == null) {
                out.add(p + "client-secret-file is missing, unreadable, empty or larger than 4 KiB: " + o.getClientSecretFile());
            }
        } else if (!blank(o.getClientSecret())) {
            secret = o.getClientSecret();
        } else {
            out.add(p + "client-secret (${PSO_OAUTH_CLIENT_SECRET}) or client-secret-file is required");
        }
        String method = o.getAuthMethod() == null ? "client_secret_basic" : o.getAuthMethod();
        if (!method.equals("client_secret_basic") && !method.equals("client_secret_post")) {
            out.add(p + "auth-method must be client_secret_basic or client_secret_post");
        }
        if (o.getTimeout() == null || o.getTimeout().toMillis() < 100 || o.getTimeout().toMillis() > 30_000) {
            out.add(p + "timeout must be from 100ms to 30s");
        }
        if (o.getRefreshSkew() == null || o.getRefreshSkew().isNegative() || o.getRefreshSkew().toSeconds() > 300) {
            out.add(p + "refresh-skew must be from 0s to 300s");
        }
        if (o.getCacheMaxEntries() < 1 || o.getCacheMaxEntries() > 100_000) {
            out.add(p + "cache-max-entries must be from 1 to 100000");
        }
        if (!blank(o.getCaFile())) {
            String pem;
            try {
                pem = Files.readString(Path.of(o.getCaFile()));
            } catch (IOException | RuntimeException e) {
                pem = "";
            }
            if (!pem.contains("-----BEGIN CERTIFICATE-----") || pem.contains("PRIVATE KEY")) {
                out.add(p + "ca-file is missing, unreadable, holds no PEM certificate or holds a private key: " + o.getCaFile());
            }
        }
        if (out.size() > before) {
            return null;
        }
        return new Settings(uri, o.getClientId(), secret, method.equals("client_secret_post"), o.getTimeout(), o.getRefreshSkew(), o.getCacheMaxEntries(), blank(o.getCaFile()) ? null : o.getCaFile(), approved);
    }

    static String mode(PsoProperties.Remote r) {
        return r.getAuth() == null || blank(r.getAuth().getMode()) ? "none" : r.getAuth().getMode();
    }

    /** Problems of one service's {@code auth} block. */
    static List<String> remoteProblems(PsoProperties.Remote r, boolean secureTransport) {
        List<String> out = new ArrayList<>();
        PsoProperties.RemoteAuth a = r.getAuth();
        String m = mode(r);
        if (!m.equals("none") && !m.equals("client-credentials") && !m.equals("token-exchange")) {
            out.add("auth.mode must be none, client-credentials or token-exchange");
            return out;
        }
        if (m.equals("none")) {
            if (a != null && (!blank(a.getScope()) || !blank(a.getAudience()) || !blank(a.getResource()))) {
                out.add("auth.scope, auth.audience and auth.resource have no effect without auth.mode");
            }
            return out;
        }
        if (r.isForwardBearer()) {
            out.add("forward-bearer and auth.mode are exclusive: a service with service credentials never receives the caller's own token");
        }
        if (!secureTransport) {
            out.add("auth.mode sends a token, which never travels in clear text between hosts: use https");
        }
        if (!blank(a.getScope()) && !SCOPE.matcher(a.getScope()).matches()) {
            out.add("auth.scope must be scope names separated by single spaces (RFC 6749)");
        }
        if (!blank(a.getAudience()) && (a.getAudience().length() > 256 || a.getAudience().chars().anyMatch(c -> c < 0x20 || c == 0x7f))) {
            out.add("auth.audience must be at most 256 characters without control characters");
        }
        if (!blank(a.getResource())) {
            boolean ok;
            try {
                URI u = new URI(a.getResource());
                ok = u.isAbsolute() && u.getRawFragment() == null;
            } catch (Exception e) {
                ok = false;
            }
            if (!ok) {
                out.add("auth.resource must be an absolute URI without a fragment (RFC 8707)");
            }
        }
        return out;
    }

    // ------------------------------------------------------------------ tokens

    /** A token for the service itself (client credentials). */
    public String clientCredentials(String scope, String audience, String resource) {
        Map<String, String> f = new LinkedHashMap<>();
        f.put("grant_type", "client_credentials");
        put(f, "scope", scope);
        put(f, "audience", audience);
        put(f, "resource", resource);
        return obtain(key("client_credentials", scope, audience, resource, ""), f, null);
    }

    /** The caller's token exchanged for one meant for the downstream service (RFC 8693). */
    public String exchange(String subjectToken, String scope, String audience, String resource) {
        Map<String, String> f = new LinkedHashMap<>();
        f.put("grant_type", TOKEN_EXCHANGE);
        f.put("subject_token", subjectToken);
        f.put("subject_token_type", ACCESS_TOKEN_TYPE);
        put(f, "audience", audience);
        put(f, "resource", resource);
        put(f, "scope", scope);
        return obtain(key(TOKEN_EXCHANGE, scope, audience, resource, subjectToken), f, unverifiedExp(subjectToken));
    }

    private String obtain(String key, Map<String, String> fields, Long subjectExp) {
        long now = clock.millis();
        synchronized (cache) {
            Entry e = cache.get(key);
            if (e != null) {
                if (e.usableUntil() > now) {
                    return e.token();
                }
                cache.remove(key);
            }
        }
        CompletableFuture<String> mine = new CompletableFuture<>();
        CompletableFuture<String> f = inflight.putIfAbsent(key, mine);
        if (f == null) {
            f = mine;
            try {
                requests.incrementAndGet();
                Issued t = request(fields);
                long at = clock.millis();
                long until = at + (t.expiresIn() == null ? 60_000L : t.expiresIn()) - s.skew().toMillis();
                if (subjectExp != null) {
                    until = Math.min(until, subjectExp * 1000 - s.skew().toMillis());
                }
                if (until > at) {
                    store(key, new Entry(t.token(), until), at);
                }
                mine.complete(t.token());
            } catch (TokenException e) {
                mine.completeExceptionally(e);
            } catch (RuntimeException e) {
                mine.completeExceptionally(new TokenException("network", null));
            } finally {
                inflight.remove(key, mine);
            }
        }
        try {
            return f.get(s.timeout().toMillis() + 1000, TimeUnit.MILLISECONDS);
        } catch (ExecutionException e) {
            throw e.getCause() instanceof TokenException t ? t : new TokenException("network", null);
        } catch (TimeoutException e) {
            throw new TokenException("timeout", null);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new TokenException("interrupted", null);
        }
    }

    private void store(String key, Entry e, long now) {
        synchronized (cache) {
            cache.remove(key);
            if (cache.size() >= s.maxEntries()) {
                cache.values().removeIf(x -> x.usableUntil() <= now);
                Iterator<String> it = cache.keySet().iterator();
                while (cache.size() >= s.maxEntries() && it.hasNext()) {
                    it.next();
                    it.remove();
                }
            }
            cache.put(key, e);
        }
    }

    int size() {
        synchronized (cache) {
            return cache.size();
        }
    }

    private record Issued(String token, Long expiresIn) { }

    private Issued request(Map<String, String> fields) {
        if (!s.approved()) {
            try {
                for (InetAddress a : InetAddress.getAllByName(s.uri().getHost())) {
                    if (blocked(a) || (a.isLoopbackAddress() && !isLoopback(s.uri().getHost()))) {
                        throw new TokenException("blocked_address", null);
                    }
                }
            } catch (UnknownHostException e) {
                throw new TokenException("dns", null);
            }
        }
        Map<String, String> all = new LinkedHashMap<>(fields);
        HttpRequest.Builder rb = HttpRequest.newBuilder(s.uri()).timeout(s.timeout())
            .header("Content-Type", "application/x-www-form-urlencoded").header("Accept", "application/json");
        if (s.post()) {
            all.put("client_id", s.clientId());
            all.put("client_secret", s.clientSecret());
        } else {
            rb.header("Authorization", "Basic " + Base64.getEncoder().encodeToString((form(s.clientId()) + ":" + form(s.clientSecret())).getBytes(StandardCharsets.UTF_8)));
        }
        StringJoiner body = new StringJoiner("&");
        all.forEach((k, v) -> body.add(form(k) + "=" + form(v)));
        CompletableFuture<Issued> f = http.sendAsync(rb.POST(HttpRequest.BodyPublishers.ofString(body.toString(), StandardCharsets.UTF_8)).build(), HttpResponse.BodyHandlers.ofInputStream())
            .thenApply(ServiceTokens::issuedOf);
        try {
            return f.get(s.timeout().toMillis(), TimeUnit.MILLISECONDS);
        } catch (TimeoutException e) {
            f.cancel(true);
            throw new TokenException("timeout", null);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new TokenException("interrupted", null);
        } catch (ExecutionException e) {
            Throwable c = e.getCause();
            if (c instanceof TokenException t) {
                throw t;
            }
            throw new TokenException(c instanceof java.net.http.HttpTimeoutException ? "timeout" : c instanceof javax.net.ssl.SSLException ? "tls" : "network", null);
        }
    }

    private static Issued issuedOf(HttpResponse<InputStream> res) {
        try (InputStream in = res.body()) {
            byte[] bytes = in.readNBytes(MAX_RESPONSE_BYTES + 1);
            if (bytes.length > MAX_RESPONSE_BYTES) {
                throw new TokenException("too_large", null);
            }
            JsonNode o;
            try {
                o = JSON.readTree(bytes);
            } catch (IOException e) {
                o = null;
            }
            int status = res.statusCode();
            if (status != 200) {
                JsonNode err = o != null && o.isObject() ? o.get("error") : null; // error_description is never kept
                throw new TokenException(status >= 300 && status < 400 ? "redirect" : "status_" + status,
                    err != null && err.isTextual() && OAUTH_ERROR.matcher(err.asText()).matches() ? err.asText() : null);
            }
            if (o == null || !o.isObject()) {
                throw new TokenException("invalid_response", null);
            }
            JsonNode token = o.get("access_token"), type = o.get("token_type"), exp = o.get("expires_in");
            if (token == null || !token.isTextual() || !TOKEN.matcher(token.asText()).matches()) {
                throw new TokenException("invalid_response", null);
            }
            if (type == null || !type.isTextual() || !type.asText().equalsIgnoreCase("bearer")) {
                throw new TokenException("token_type", null);
            }
            if (exp != null && (!exp.isNumber() || exp.asDouble() <= 0)) {
                throw new TokenException("invalid_response", null);
            }
            return new Issued(token.asText(), exp == null ? null : (long) (exp.asDouble() * 1000));
        } catch (IOException e) {
            throw new TokenException("network", null);
        }
    }

    // ------------------------------------------------------------------ helpers

    private static void put(Map<String, String> f, String k, String v) {
        if (!blank(v)) {
            f.put(k, v);
        }
    }

    private static String key(String... parts) {
        StringBuilder b = new StringBuilder();
        for (String p : parts) {
            String x = p == null ? "" : p;
            b.append(x.length()).append(':').append(x).append('|');
        }
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(b.toString().getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    /** {@code exp} of a JWT payload read WITHOUT verification (the inbound authentication verified it), or null. */
    static Long unverifiedExp(String token) {
        String[] p = token.split("\\.");
        if (p.length != 3) {
            return null;
        }
        try {
            JsonNode exp = JSON.readTree(Base64.getUrlDecoder().decode(p[1])).get("exp");
            return exp != null && exp.isNumber() ? exp.asLong() : null;
        } catch (IOException | RuntimeException e) {
            return null;
        }
    }

    private static String form(String v) {
        return URLEncoder.encode(v, StandardCharsets.UTF_8);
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

    private static boolean isLoopback(String host) {
        String h = host.replaceAll("^\\[|\\]$", "").toLowerCase(Locale.ROOT);
        return h.equals("localhost") || h.equals("::1") || h.startsWith("127.");
    }

    private static boolean isIpLiteral(String h) {
        return h.matches("^\\d{1,3}(\\.\\d{1,3}){3}$") || h.contains(":");
    }

    /** Private, link-local (metadata), shared (CGNAT), benchmarking, documentation, multicast, reserved and unspecified addresses. */
    static boolean blocked(InetAddress a) {
        if (a.isLoopbackAddress()) {
            return false;
        }
        if (a.isAnyLocalAddress() || a.isSiteLocalAddress() || a.isLinkLocalAddress() || a.isMulticastAddress()) {
            return true;
        }
        byte[] b = a.getAddress();
        if (a instanceof Inet4Address) {
            int b0 = b[0] & 0xff;
            int b1 = b[1] & 0xff;
            return b0 == 0 || (b0 == 100 && b1 >= 64 && b1 <= 127) || (b0 == 192 && b1 == 0) || (b0 == 198 && (b1 == 18 || b1 == 19)) || b0 >= 224;
        }
        if (a instanceof Inet6Address) {
            int first = ((b[0] & 0xff) << 8) | (b[1] & 0xff);
            return (first & 0xfe00) == 0xfc00 || (first == 0x2001 && (b[2] & 0xff) == 0x0d && (b[3] & 0xff) == 0xb8);
        }
        return false;
    }

    private static boolean blank(String s) {
        return s == null || s.isBlank();
    }
}
