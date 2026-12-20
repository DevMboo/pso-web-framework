package com.pso.spring.http;

/**
 * Failure of an outbound call. The message is safe to log and to show: it names the service and the kind of failure, never the
 * full URL, query string, headers, tokens or the remote response body.
 */
public class PsoHttpException extends RuntimeException {

    public enum Kind {
        /** The destination is not allowed: unknown service name or an unsafe path. Nothing was sent. */
        POLICY,
        CONNECT,
        TIMEOUT,
        TLS,
        RESPONSE_TOO_LARGE,
        /** The remote service answered 4xx. Not retried. */
        REMOTE_CLIENT_ERROR,
        /** The remote service answered 5xx. */
        REMOTE_SERVER_ERROR,
        CANCELLED,
        /** The circuit breaker of the service is open: nothing was sent. Answered as upstream_unavailable (503) with Retry-After. */
        CIRCUIT_OPEN,
        /** The service uses service credentials (auth.mode) and the identity provider issued no token. Nothing was sent. */
        CREDENTIALS,
        /** The response could not be converted to the requested type. */
        INVALID_RESPONSE
    }

    private final String service;
    private final Kind kind;
    private final Integer status;
    private Long retryAfterMillis;

    public PsoHttpException(String service, Kind kind, Integer status, String message, Throwable cause) {
        super(message, cause);
        this.service = service;
        this.kind = kind;
        this.status = status;
    }

    public String service() { return service; }
    public Kind kind() { return kind; }
    /** The remote HTTP status when the failure is a remote answer, otherwise null. */
    public Integer status() { return status; }

    /**
     * True when the remote service answered with exactly this status. For translating a remote outcome on purpose:
     * {@code catch (PsoHttpException e) { if (e.isStatus(404)) throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_ENTITY, "unknown customer"); throw e; }}
     */
    public boolean isStatus(int httpStatus) { return status != null && status == httpStatus; }

    /** For {@link Kind#CIRCUIT_OPEN}: seconds until the circuit lets a probe through (rounded up); otherwise null. */
    public Long retryAfterSeconds() { return kind == Kind.CIRCUIT_OPEN && retryAfterMillis != null ? Math.max(1, (retryAfterMillis + 999) / 1000) : null; }

    /** the wait the remote asked for (Retry-After of a retried answer) or, when the circuit is open, the time until a probe */
    Long retryAfterMillis() { return retryAfterMillis; }

    PsoHttpException retryAfter(long millis) {
        this.retryAfterMillis = millis;
        return this;
    }
}
