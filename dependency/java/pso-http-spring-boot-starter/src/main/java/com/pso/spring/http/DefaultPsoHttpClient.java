package com.pso.spring.http;

import com.pso.spring.autoconfigure.PsoProperties;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.ConnectException;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.http.HttpClient;
import java.net.http.HttpConnectTimeoutException;
import java.net.http.HttpTimeoutException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.util.function.Supplier;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ThreadLocalRandom;
import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLException;
import javax.net.ssl.TrustManagerFactory;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.client.ClientHttpRequestInterceptor;
import org.springframework.http.client.ClientHttpResponse;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.http.client.support.HttpRequestWrapper;
import org.springframework.web.client.ResourceAccessException;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientResponseException;

/**
 * {@link PsoHttpClient} on top of Spring's {@link RestClient} and the JDK {@link HttpClient} (no custom transport). One client per
 * declared service, validated when the application starts, so a bad configuration prevents readiness instead of failing later.
 */
public class DefaultPsoHttpClient implements PsoHttpClient, DisposableBean {

    private static final Logger log = LoggerFactory.getLogger(DefaultPsoHttpClient.class);
    private static final Set<HttpMethod> IDEMPOTENT = Set.of(HttpMethod.GET, HttpMethod.HEAD, HttpMethod.PUT, HttpMethod.DELETE, HttpMethod.OPTIONS);

    private final Map<String, Remote> remotes = new LinkedHashMap<>();
    private final ExecutorService async = Executors.newVirtualThreadPerTaskExecutor();
    private final String correlationHeader;

    /**
     * One configured remote service. The HTTP client is rebuilt when its TLS files change (checked at most once per second), so
     * certificates can be rotated without restarting the application; a bad replacement keeps the previous client.
     */
    private static final class Remote {
        private final String name;
        private final PsoProperties.Retry retry;
        private final Supplier<RestClient> factory;
        private final List<String> tlsFiles;
        private volatile RestClient client;
        private volatile String stamp;
        private volatile long checkedAt = System.currentTimeMillis();
        /** null unless circuit-breaker.enabled */
        private volatile PsoCircuitBreaker breaker;
        private final java.util.concurrent.atomic.AtomicLong retries = new java.util.concurrent.atomic.AtomicLong();

        Remote(String name, PsoProperties.Retry retry, Supplier<RestClient> factory, List<String> tlsFiles) {
            this.name = name;
            this.retry = retry;
            this.factory = factory;
            this.tlsFiles = tlsFiles;
            this.client = factory.get(); // an invalid configuration fails here, at start-up
            this.stamp = signature();
        }

        String name() { return name; }

        PsoProperties.Retry retry() { return retry; }

        private String signature() {
            StringBuilder sb = new StringBuilder();
            for (String f : tlsFiles) {
                try {
                    sb.append(f).append(':').append(Files.getLastModifiedTime(Path.of(f)).toMillis()).append(':').append(Files.size(Path.of(f))).append('|');
                } catch (java.io.IOException e) {
                    sb.append(f).append(":missing|");
                }
            }
            return sb.toString();
        }

        RestClient client() {
            if (!tlsFiles.isEmpty()) {
                long now = System.currentTimeMillis();
                if (now - checkedAt >= 1000) {
                    checkedAt = now;
                    String s = signature();
                    if (!s.equals(stamp)) {
                        stamp = s; // retry only on the next change
                        try {
                            client = factory.get();
                            log.info("TLS material of \"{}\" was rotated and is now in use", name);
                        } catch (RuntimeException e) {
                            log.warn("TLS material of \"{}\" changed but is not usable ({}); the previous material stays in use", name, e.getClass().getSimpleName());
                        }
                    }
                }
            }
            return client;
        }
    }

    private final io.micrometer.observation.ObservationRegistry observations;

    public DefaultPsoHttpClient(PsoProperties props) {
        this(props, null);
    }

    /** @param observations when present, every call is observed (client span, http.client.requests, traceparent propagation) */
    public DefaultPsoHttpClient(PsoProperties props, io.micrometer.observation.ObservationRegistry observations) {
        this(props, observations, false, false);
    }

    /** Service credentials for remote services configured with {@code auth.mode}; null when none is. */
    private final ServiceTokens tokens;

    /**
     * @param production the prod profile is active (plain http to a loopback token endpoint is then refused)
     * @param literalClientSecret {@code pso.http.client.oauth.client-secret} is a literal in a configuration file (refused)
     */
    public DefaultPsoHttpClient(PsoProperties props, io.micrometer.observation.ObservationRegistry observations, boolean production, boolean literalClientSecret) {
        this.observations = observations;
        this.correlationHeader = props.getObservability().getCorrelation().getHeader();
        List<String> problems = new ArrayList<>();
        ServiceTokens.Settings oauth = ServiceTokens.settings(props.getHttp().getClient(), production, literalClientSecret, problems);
        ServiceTokens built = null;
        if (oauth != null) {
            try {
                built = new ServiceTokens(oauth, java.time.Clock.systemUTC());
            } catch (IllegalStateException ex) {
                problems.add(ex.getMessage());
            }
        }
        this.tokens = built;
        for (Map.Entry<String, PsoProperties.Remote> e : props.getHttp().getClient().getServices().entrySet()) {
            try {
                remotes.put(e.getKey(), build(e.getKey(), e.getValue()));
            } catch (IllegalArgumentException | IllegalStateException ex) {
                problems.add("pso.http.client.services." + e.getKey() + ": " + ex.getMessage());
            }
        }
        if (!problems.isEmpty()) {
            throw new IllegalStateException("Invalid PSO HTTP client configuration:\n - " + String.join("\n - ", problems));
        }
    }

    // ------------------------------------------------------------------ configuration

    private Remote build(String name, PsoProperties.Remote cfg) {
        if (!name.matches("^[A-Za-z][A-Za-z0-9_-]*$")) {
            throw new IllegalArgumentException("service names use letters, digits, - and _");
        }
        URI base = parseBase(cfg);
        if (cfg.getConnectTimeout().isNegative() || cfg.getConnectTimeout().isZero() || cfg.getReadTimeout().isNegative() || cfg.getReadTimeout().isZero()) {
            throw new IllegalArgumentException("timeouts must be positive");
        }
        long max = cfg.getMaxResponseSize().toBytes();
        if (max <= 0) {
            throw new IllegalArgumentException("max-response-size must be positive");
        }
        boolean https = "https".equals(base.getScheme());
        boolean secureTransport = https || isLoopback(base.getHost());
        String audience = blank(cfg.getAudience()) ? null : cfg.getAudience();
        List<String> authProblems = ServiceTokens.remoteProblems(cfg, secureTransport);
        if (!authProblems.isEmpty()) {
            throw new IllegalArgumentException(String.join("; ", authProblems));
        }
        PsoProperties.RemoteAuth auth = "none".equals(ServiceTokens.mode(cfg)) ? null : cfg.getAuth();
        Supplier<RestClient> factory = () -> {
            HttpClient.Builder hb = HttpClient.newBuilder().connectTimeout(cfg.getConnectTimeout()).followRedirects(HttpClient.Redirect.NEVER);
            if (https) {
                SSLContext ssl = sslContext(cfg.getTls());
                if (ssl != null) {
                    hb.sslContext(ssl);
                }
            }
            JdkClientHttpRequestFactory requestFactory = new JdkClientHttpRequestFactory(hb.build());
            requestFactory.setReadTimeout(cfg.getReadTimeout());
            RestClient.Builder rb = RestClient.builder();
            if (observations != null) {
                rb.observationRegistry(observations);
            }
            return rb
                .baseUrl(base.toString())
                .requestFactory(requestFactory)
                .requestInterceptor(responseLimit(name, max))
                .requestInterceptor(propagation(name, cfg.isForwardBearer(), audience, secureTransport, auth))
                .build();
        };
        resilience(cfg);
        Remote remote = new Remote(name, cfg.getRetry(), factory, https ? tlsFiles(cfg.getTls()) : List.of());
        if (cfg.getCircuitBreaker().isEnabled()) {
            remote.breaker = new PsoCircuitBreaker(name, cfg.getCircuitBreaker());
        }
        return remote;
    }

    /** Retry and circuit-breaker settings that bean validation cannot express. */
    private static void resilience(PsoProperties.Remote cfg) {
        PsoProperties.Retry r = cfg.getRetry();
        if (r.getBackoff() == null || r.getBackoff().isNegative() || r.getBackoff().isZero() || r.getMaxBackoff() == null || r.getDeadline() == null || r.getDeadline().isNegative() || r.getDeadline().isZero()) {
            throw new IllegalArgumentException("retry.backoff and retry.deadline must be positive and retry.max-backoff set");
        }
        if (r.getMaxBackoff().compareTo(r.getBackoff()) < 0) {
            throw new IllegalArgumentException("retry.max-backoff must not be lower than retry.backoff");
        }
        if (r.getMaxBackoff().compareTo(Duration.ofMinutes(1)) > 0) {
            throw new IllegalArgumentException("retry.max-backoff must be at most 1m");
        }
        PsoProperties.CircuitBreaker cb = cfg.getCircuitBreaker();
        if (cb.getOpenDuration() == null || cb.getOpenDuration().toMillis() < 100 || cb.getOpenDuration().compareTo(Duration.ofHours(1)) > 0) {
            throw new IllegalArgumentException("circuit-breaker.open-duration must be between 100ms and 1h");
        }
        if (cb.getFailureThreshold() < 1 || cb.getFailureThreshold() > 1000 || cb.getHalfOpenProbes() < 1 || cb.getHalfOpenProbes() > 100) {
            throw new IllegalArgumentException("circuit-breaker.failure-threshold must be 1..1000 and circuit-breaker.half-open-probes 1..100");
        }
    }

    private static boolean isLoopback(String host) {
        String h = host.replaceAll("^\\[|\\]$", "").toLowerCase();
        return h.equals("localhost") || h.equals("::1") || h.startsWith("127.");
    }

    private static List<String> tlsFiles(PsoProperties.Tls tls) {
        List<String> files = new ArrayList<>();
        for (String f : new String[] { tls.getCaFile(), tls.getCertFile(), tls.getKeyFile(), tls.getTrustStore(), tls.getKeyStore() }) {
            if (!blank(f)) {
                files.add(f);
            }
        }
        return files;
    }

    private static URI parseBase(PsoProperties.Remote cfg) {
        if (cfg.getBaseUrl() == null || cfg.getBaseUrl().isBlank()) {
            throw new IllegalArgumentException("base-url is required");
        }
        URI u;
        try {
            u = new URI(cfg.getBaseUrl().replaceAll("/+$", ""));
        } catch (URISyntaxException e) {
            throw new IllegalArgumentException("base-url is not a valid URL");
        }
        if (u.getHost() == null || u.getScheme() == null || !(u.getScheme().equals("http") || u.getScheme().equals("https"))) {
            throw new IllegalArgumentException("base-url must be an absolute http(s) URL");
        }
        if (u.getUserInfo() != null || u.getQuery() != null || u.getFragment() != null) {
            throw new IllegalArgumentException("base-url must not contain credentials, a query or a fragment");
        }
        boolean loopback = u.getHost().equals("localhost") || u.getHost().equals("127.0.0.1") || u.getHost().equals("[::1]");
        if (u.getScheme().equals("http") && !loopback && !cfg.isAllowInsecureHttp()) {
            throw new IllegalArgumentException("plain http is refused for non-loopback hosts; use https (or set allow-insecure-http for a trusted network)");
        }
        return u;
    }

    /**
     * Trusted authorities and the client identity for mutual TLS, from PEM files (ca-file, cert-file + key-file: the format the
     * orchestrator, the JWKS authority and `pso tls:init` use) or from key stores (trust-store, key-store: PKCS12 or JKS).
     * Either form only says what is trusted and what is presented: certificate and host name verification stay on (JDK defaults).
     */
    private static SSLContext sslContext(PsoProperties.Tls tls) {
        boolean pemTrust = !blank(tls.getCaFile());
        boolean pemKey = !blank(tls.getCertFile()) || !blank(tls.getKeyFile());
        if (pemTrust && !blank(tls.getTrustStore())) {
            throw new IllegalArgumentException("tls.ca-file and tls.trust-store both name the trusted authorities: set one of them");
        }
        if (pemKey && !blank(tls.getKeyStore())) {
            throw new IllegalArgumentException("tls.cert-file/tls.key-file and tls.key-store both name the client certificate: set one of them");
        }
        if (blank(tls.getCertFile()) != blank(tls.getKeyFile())) {
            throw new IllegalArgumentException("tls.cert-file and tls.key-file must be set together (mutual TLS needs both)");
        }
        if (!pemTrust && !pemKey && blank(tls.getTrustStore()) && blank(tls.getKeyStore()) && blank(tls.getServerName())) {
            return null;
        }
        try {
            TrustManagerFactory tmf = null;
            if (pemTrust || !blank(tls.getTrustStore()) || !blank(tls.getServerName())) {
                tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
                tmf.init(pemTrust ? PemMaterial.trustStore(tls.getCaFile())
                    : blank(tls.getTrustStore()) ? (KeyStore) null : load(tls.getTrustStore(), tls.getTrustStoreType(), tls.getTrustStorePassword()));
            }
            KeyManagerFactory kmf = null;
            if (pemKey) {
                kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
                kmf.init(PemMaterial.keyStore(tls.getCertFile(), tls.getKeyFile(), tls.getKeyPassword()), new char[0]);
            } else if (!blank(tls.getKeyStore())) {
                kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
                kmf.init(load(tls.getKeyStore(), tls.getKeyStoreType(), tls.getKeyStorePassword()), password(tls.getKeyStorePassword()));
            }
            SSLContext ctx = SSLContext.getInstance("TLS");
            javax.net.ssl.TrustManager[] trust = tmf == null ? null : tmf.getTrustManagers();
            if (trust != null && !blank(tls.getServerName())) {
                trust = ServiceIdentity.pin(trust, tls.getServerName());
            }
            ctx.init(kmf == null ? null : kmf.getKeyManagers(), trust, null);
            return ctx;
        } catch (PemMaterial.PemException e) {
            // these messages name the file and the reason and nothing else
            throw new IllegalStateException("TLS material could not be loaded: " + e.getMessage());
        } catch (Exception e) {
            // never include passwords or file contents; the cause class is enough to diagnose
            throw new IllegalStateException("TLS material could not be loaded (" + e.getClass().getSimpleName() + "): check tls.trust-store / tls.key-store paths, types and passwords");
        }
    }

    private static KeyStore load(String file, String type, String password) throws Exception {
        KeyStore ks = KeyStore.getInstance(type);
        try (InputStream in = Files.newInputStream(Path.of(file))) {
            ks.load(in, password(password));
        }
        return ks;
    }

    private static char[] password(String p) {
        return p == null ? new char[0] : p.toCharArray();
    }

    private static boolean blank(String s) {
        return s == null || s.isBlank();
    }

    // ------------------------------------------------------------------ interceptors

    private ClientHttpRequestInterceptor responseLimit(String service, long max) {
        return (request, body, execution) -> {
            ClientHttpResponse response = execution.execute(request, body);
            long declared = response.getHeaders().getContentLength();
            if (declared > max) {
                response.close();
                throw tooLarge(service);
            }
            return new ClientHttpResponse() {
                @Override public org.springframework.http.HttpStatusCode getStatusCode() throws IOException { return response.getStatusCode(); }
                @Override public String getStatusText() throws IOException { return response.getStatusText(); }
                @Override public void close() { response.close(); }
                @Override public HttpHeaders getHeaders() { return response.getHeaders(); }
                @Override public InputStream getBody() throws IOException { return new Bounded(response.getBody(), max, service); }
            };
        };
    }

    private static PsoHttpException tooLarge(String service) {
        return new PsoHttpException(service, PsoHttpException.Kind.RESPONSE_TOO_LARGE, null, "response from \"" + service + "\" exceeds the configured max-response-size", null);
    }

    private static final class Bounded extends FilterInputStream {
        private final long max;
        private final String service;
        private long read;

        Bounded(InputStream in, long max, String service) {
            super(in);
            this.max = max;
            this.service = service;
        }

        private void count(long n) {
            if (n > 0 && (read += n) > max) {
                throw tooLarge(service);
            }
        }

        @Override public int read() throws IOException { int b = super.read(); if (b >= 0) { count(1); } return b; }
        @Override public int read(byte[] b, int off, int len) throws IOException { int n = super.read(b, off, len); count(n); return n; }
    }

    /** Correlation id from the current request, and the caller's bearer token ONLY for services configured to receive it. */
    private ClientHttpRequestInterceptor propagation(String service, boolean forwardBearer, String audience, boolean secureTransport, PsoProperties.RemoteAuth auth) {
        return (request, body, execution) -> {
            HttpRequestWrapper wrapped = new HttpRequestWrapper(request);
            String correlation = MDC.get("correlationId");
            if (correlation != null && !wrapped.getHeaders().containsKey(correlationHeader)) {
                wrapped.getHeaders().set(correlationHeader, correlation);
            }
            if (auth != null) {
                // service credentials: the token obtained for this service replaces whatever the request carried; nothing is sent without it
                wrapped.getHeaders().setBearerAuth(serviceToken(service, auth));
            } else if (forwardBearer) {
                String token = BearerSource.currentToken();
                if (token != null) {
                    String refused = BearerPolicy.refusal(secureTransport, audience, BearerSource.currentAudiences());
                    if (refused != null) {
                        log.warn("bearer token not forwarded to \"{}\": {}", service, refused);
                    } else {
                        wrapped.getHeaders().setBearerAuth(token);
                    }
                }
            }
            return execution.execute(wrapped, body);
        };
    }

    /** The token a service configured with {@code auth.mode} receives (client credentials or the caller's token exchanged). */
    private String serviceToken(String service, PsoProperties.RemoteAuth auth) {
        if (tokens == null) {
            throw new PsoHttpException(service, PsoHttpException.Kind.CREDENTIALS, null, "no OAuth client is configured for \"" + service + "\"", null);
        }
        try {
            if ("client-credentials".equals(auth.getMode())) {
                return tokens.clientCredentials(auth.getScope(), auth.getAudience(), auth.getResource());
            }
            String caller = BearerSource.currentToken();
            if (caller == null) {
                throw new PsoHttpException(service, PsoHttpException.Kind.POLICY, null, "\"" + service + "\" uses token exchange, which needs the verified bearer token of the current request", null);
            }
            return tokens.exchange(caller, auth.getScope(), auth.getAudience(), auth.getResource());
        } catch (ServiceTokens.TokenException e) {
            log.warn("service token could not be obtained: \"{}\" was not called (auth={} reason={}{})", service, auth.getMode(), e.code(), e.oauthError() == null ? "" : " oauthError=" + e.oauthError());
            throw new PsoHttpException(service, PsoHttpException.Kind.CREDENTIALS, null, "no token could be obtained for \"" + service + "\" from the identity provider (" + e.code() + ")", null);
        }
    }

    // ------------------------------------------------------------------ API

    @Override public <T> T get(String service, String path, Class<T> type, Object... vars) { return exchange(PsoRequest.of(HttpMethod.GET, service, path, vars), type); }
    @Override public <T> T post(String service, String path, Object body, Class<T> type, Object... vars) { return exchange(PsoRequest.of(HttpMethod.POST, service, path, vars).body(body), type); }
    @Override public <T> T put(String service, String path, Object body, Class<T> type, Object... vars) { return exchange(PsoRequest.of(HttpMethod.PUT, service, path, vars).body(body), type); }
    @Override public <T> T patch(String service, String path, Object body, Class<T> type, Object... vars) { return exchange(PsoRequest.of(HttpMethod.PATCH, service, path, vars).body(body), type); }
    @Override public void delete(String service, String path, Object... vars) { exchange(PsoRequest.of(HttpMethod.DELETE, service, path, vars), Void.class); }

    @Override
    public <T> Future<T> exchangeAsync(PsoRequest request, Class<T> type) {
        // the security context and MDC are thread-local: carry them into the worker so bearer forwarding and correlation still work
        var context = BearerSource.captureContext();
        Map<String, String> mdc = MDC.getCopyOfContextMap();
        return async.submit(() -> {
            if (mdc != null) {
                MDC.setContextMap(mdc);
            }
            try (var scope = BearerSource.restore(context)) {
                return exchange(request, type);
            } finally {
                MDC.clear();
            }
        });
    }

    @Override
    public <T> T exchange(PsoRequest req, Class<T> type) {
        Remote remote = remotes.get(req.service());
        if (remote == null) {
            throw new PsoHttpException(String.valueOf(req.service()), PsoHttpException.Kind.POLICY, null,
                "unknown service \"" + req.service() + "\": declare it under pso.http.client.services", null);
        }
        String problem = pathProblem(req.path());
        if (problem != null) {
            throw new PsoHttpException(remote.name(), PsoHttpException.Kind.POLICY, null, "refused path for \"" + remote.name() + "\": " + problem, null);
        }
        PsoProperties.Retry retry = remote.retry();
        int attempts = retryable(retry, req) ? retry.getMaxAttempts() : 1;
        long deadline = System.nanoTime() + retry.getDeadline().toNanos();
        PsoCircuitBreaker breaker = remote.breaker;
        PsoHttpException last = null;
        for (int attempt = 1; ; attempt++) {
            PsoCircuitBreaker.Permit permit = null;
            if (breaker != null) {
                permit = breaker.acquire();
                if (permit == null) {
                    if (last != null) {
                        throw last; // the circuit opened during this call: the last real failure is the answer
                    }
                    long seconds = Math.max(1, (breaker.millisUntilProbe() + 999) / 1000);
                    throw new PsoHttpException(remote.name(), PsoHttpException.Kind.CIRCUIT_OPEN, null,
                        "the circuit of \"" + remote.name() + "\" is open: the call was not sent", null).retryAfter(seconds * 1000);
                }
            }
            try {
                T result = once(remote, req, type);
                if (permit != null) {
                    breaker.record(permit, false);
                }
                return result;
            } catch (PsoHttpException e) {
                if (permit != null) {
                    switch (e.kind()) {
                        case CONNECT, TIMEOUT, TLS -> breaker.record(permit, true);
                        case REMOTE_SERVER_ERROR -> breaker.record(permit, true);
                        case REMOTE_CLIENT_ERROR, INVALID_RESPONSE, RESPONSE_TOO_LARGE -> breaker.record(permit, false);
                        default -> breaker.release(permit); // nothing was sent, or the call was cancelled
                    }
                }
                last = e;
                if (attempt >= attempts || !transientFailure(e)) {
                    throw e;
                }
                long waitMillis = e.retryAfterMillis() != null ? e.retryAfterMillis() : backoff(retry, attempt);
                if (System.nanoTime() + waitMillis * 1_000_000L >= deadline) {
                    throw e; // the wait would end after the deadline of the call
                }
                remote.retries.incrementAndGet();
                log.debug("retrying {} {} (attempt {} of {}) in {} ms after {}", req.method(), remote.name(), attempt + 1, attempts, waitMillis, e.kind());
                pause(remote, waitMillis);
            } catch (RuntimeException e) {
                if (permit != null) {
                    breaker.release(permit);
                }
                throw e;
            }
        }
    }

    /** Full-jitter exponential backoff before attempt {@code made + 1}: random(0, min(max-backoff, backoff * 2^(made-1))). */
    static long backoff(PsoProperties.Retry retry, int made) {
        long cap = Math.min(retry.getMaxBackoff().toMillis(), retry.getBackoff().toMillis() * (1L << Math.min(30, Math.max(0, made - 1))));
        return cap <= 0 ? 0 : ThreadLocalRandom.current().nextLong(cap + 1);
    }

    /** Retry-After (delta-seconds or an HTTP-date) in milliseconds, or null when absent or unreadable. */
    static Long retryAfterMillis(String value) {
        if (value == null || value.isBlank()) {
            return null;
        }
        String v = value.trim();
        if (v.matches("\\d{1,9}")) {
            return Long.parseLong(v) * 1000;
        }
        try {
            long at = java.time.ZonedDateTime.parse(v, java.time.format.DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli();
            return Math.max(0, at - System.currentTimeMillis());
        } catch (java.time.format.DateTimeParseException ex) {
            return null;
        }
    }

    /** Circuit-breaker state of every service that has one enabled (for metrics and diagnostics). */
    public Map<String, PsoCircuitBreaker.Snapshot> circuits() {
        Map<String, PsoCircuitBreaker.Snapshot> out = new LinkedHashMap<>();
        remotes.forEach((name, r) -> {
            if (r.breaker != null) {
                out.put(name, r.breaker.snapshot());
            }
        });
        return out;
    }

    /** Retries made so far per declared service. */
    public Map<String, Long> retries() {
        Map<String, Long> out = new LinkedHashMap<>();
        remotes.forEach((name, r) -> out.put(name, r.retries.get()));
        return out;
    }

    private <T> T once(Remote remote, PsoRequest req, Class<T> type) {
        try {
            RestClient.RequestBodySpec spec = remote.client().method(req.method()).uri(req.path(), req.uriVariables());
            req.headers().forEach(spec::header);
            if (req.body() != null) {
                spec.body(req.body());
            }
            RestClient.ResponseSpec response = spec.retrieve();
            return type == Void.class ? voidResult(response) : response.body(type);
        } catch (PsoHttpException e) {
            throw e;
        } catch (RestClientResponseException e) {
            int status = e.getStatusCode().value();
            PsoHttpException.Kind kind = status >= 500 ? PsoHttpException.Kind.REMOTE_SERVER_ERROR : PsoHttpException.Kind.REMOTE_CLIENT_ERROR;
            PsoHttpException failure = new PsoHttpException(remote.name(), kind, status, "\"" + remote.name() + "\" answered HTTP " + status, null);
            Long after = status >= 500 && e.getResponseHeaders() != null ? retryAfterMillis(e.getResponseHeaders().getFirst("Retry-After")) : null;
            throw after == null ? failure : failure.retryAfter(after);
        } catch (ResourceAccessException e) {
            throw map(remote.name(), e);
        } catch (org.springframework.web.client.RestClientException e) {
            throw new PsoHttpException(remote.name(), PsoHttpException.Kind.INVALID_RESPONSE, null, "invalid response from \"" + remote.name() + "\"", null);
        }
    }

    @SuppressWarnings("unchecked")
    private static <T> T voidResult(RestClient.ResponseSpec response) {
        response.toBodilessEntity();
        return (T) null;
    }

    private static PsoHttpException map(String service, ResourceAccessException e) {
        for (Throwable t = e; t != null; t = t.getCause()) {
            if (t instanceof PsoHttpException p) {
                return p;
            }
            if (t instanceof SSLException) {
                return new PsoHttpException(service, PsoHttpException.Kind.TLS, null, "TLS failure talking to \"" + service + "\" (certificate or handshake rejected)", null);
            }
            if (t instanceof HttpConnectTimeoutException || t instanceof HttpTimeoutException || t instanceof java.net.SocketTimeoutException) {
                return new PsoHttpException(service, PsoHttpException.Kind.TIMEOUT, null, "timeout talking to \"" + service + "\"", null);
            }
            if (t instanceof InterruptedException) {
                Thread.currentThread().interrupt();
                return new PsoHttpException(service, PsoHttpException.Kind.CANCELLED, null, "call to \"" + service + "\" was cancelled", null);
            }
            if (t instanceof ConnectException) {
                return new PsoHttpException(service, PsoHttpException.Kind.CONNECT, null, "cannot connect to \"" + service + "\"", null);
            }
        }
        return new PsoHttpException(service, PsoHttpException.Kind.CONNECT, null, "I/O failure talking to \"" + service + "\"", null);
    }

    // ------------------------------------------------------------------ policy helpers

    /** Paths are relative: no scheme or authority, no dot segments, no encoded traversal. @return the reason, or null when acceptable */
    static String pathProblem(String path) {
        if (path == null || !path.startsWith("/")) {
            return "must start with /";
        }
        if (path.startsWith("//") || path.contains("://") || path.contains("\\") || path.contains("\r") || path.contains("\n")) {
            return "must be a plain path, not a URL";
        }
        String lower = path.toLowerCase();
        if (lower.contains("/../") || lower.endsWith("/..") || lower.contains("/./") || lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c")) {
            return "dot segments and encoded separators are not allowed";
        }
        return null;
    }

    private static boolean retryable(PsoProperties.Retry retry, PsoRequest req) {
        if (retry.getMaxAttempts() <= 1) {
            return false;
        }
        if (req.body() instanceof InputStream || req.body() instanceof org.springframework.core.io.InputStreamResource) {
            return false; // a stream is read once: it cannot be sent again
        }
        if (IDEMPOTENT.contains(req.method())) {
            return true;
        }
        return retry.isRetryNonIdempotent() && req.headers().keySet().stream().anyMatch(h -> h.equalsIgnoreCase("Idempotency-Key"));
    }

    private static boolean transientFailure(PsoHttpException e) {
        return switch (e.kind()) {
            case CONNECT, TIMEOUT -> true;
            case REMOTE_SERVER_ERROR -> e.status() != null && (e.status() == 502 || e.status() == 503 || e.status() == 504);
            default -> false;
        };
    }

    private void pause(Remote remote, long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new PsoHttpException(remote.name(), PsoHttpException.Kind.CANCELLED, null, "call to \"" + remote.name() + "\" was cancelled", e);
        }
    }

    @Override
    public void destroy() {
        async.shutdownNow();
    }
}
