<?php

declare(strict_types=1);

namespace Pso\Laravel;

use Illuminate\Http\Client\ConnectionException;
use Illuminate\Http\Client\PendingRequest;
use Illuminate\Http\Client\Response;
use Illuminate\Support\Facades\Http;
use Pso\Http\Correlation;
use Pso\Observability\Tracing;
use Pso\Security\ServiceTokenException;
use Pso\Security\ServiceTokens;
use Pso\Settings\PsoSettings;
use Psr\Log\LoggerInterface;
use Psr\Http\Message\StreamInterface;
use Psr\Log\NullLogger;

/**
 * Calls to the other services of the workspace by name (PSO_UPSTREAM_<NAME>), on Laravel's HTTP client: TLS verified against the workspace
 * authority, mutual TLS with the service's certificate when configured, correlation id and trace context propagated, bounded time and size,
 * no redirects. A failure is an UpstreamException whose kind is a PSO problem kind.
 *
 * Retries (PSO_UPSTREAM_<NAME>_RETRY_*, the semantics shared by every PSO runtime): GET, HEAD, OPTIONS, PUT and DELETE are retried on a
 * connection failure, a timeout or a 502/503/504 answer, up to RETRY_MAX_ATTEMPTS attempts in all (default 2), with an exponential backoff
 * with full jitter (RETRY_BACKOFF_MS, capped by RETRY_MAX_BACKOFF_MS) or exactly the Retry-After of the answer. POST and PATCH are retried
 * only when RETRY_NON_IDEMPOTENT=true AND the request carries an Idempotency-Key (BEHAVIOUR CHANGE: before, a POST with an Idempotency-Key
 * was retried without any flag). A stream body is never re-sent; TLS failures, other statuses and too large answers are never retried.
 * The deadline of a call is RETRY_MAX_ATTEMPTS x 7 s (the connect + total timeout of one attempt): a wait that would end after it is not
 * started and the last failure is the answer, mapped as always.
 *
 * Circuit breaker (PSO_UPSTREAM_<NAME>_CIRCUIT_BREAKER=true, opt-in): see CircuitBreaker. While it is open a call fails fast, nothing sent,
 * with an UpstreamException of kind upstream_unavailable whose $circuitOpen is true. The state is per PHP process (under PHP-FPM, per
 * worker): see circuitState().
 */
final class ServiceClient
{
    private const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
    /** connect (2 s) + total (5 s) timeout of one attempt (see to()): the deadline of a call is maxAttempts times this */
    private const ATTEMPT_SECONDS = 7;

    private readonly ?ServiceTokens $tokens;

    /** @param ?ServiceTokens $tokens default: the process-wide token cache of PSO_OAUTH_* (when configured) */
    public function __construct(private readonly PsoSettings $settings, ?ServiceTokens $tokens = null, private readonly LoggerInterface $logger = new NullLogger())
    {
        $this->tokens = $tokens ?? ($settings->oauth !== null ? ServiceTokens::shared($settings->oauth) : null);
    }

    /**
     * PSO_UPSTREAM_<NAME>_AUTH: client-credentials sends the service token (a caller token passed by the application is refused), token-exchange
     * sends the token exchanged for the caller's (no caller token is refused); a token that cannot be obtained fails the call before anything is sent.
     *
     * @param array<string, mixed> $u
     */
    private function authorize(string $service, array $u, PendingRequest $r, #[\SensitiveParameter] ?string $bearer): PendingRequest
    {
        $auth = $u['auth'] ?? 'none';
        if ($auth === 'none') {
            return $bearer !== null ? $r->withToken($bearer) : $r;
        }
        if (($auth === 'client-credentials' && $bearer !== null) || ($auth === 'token-exchange' && ($bearer === null || $bearer === '')) || $this->tokens === null) {
            throw new UpstreamException('upstream_policy', $service);
        }
        try {
            $token = $this->tokens->token($auth === 'token-exchange' ? ServiceTokens::TOKEN_EXCHANGE : ServiceTokens::CLIENT_CREDENTIALS,
                $u['authScope'] ?? null, $u['authAudience'] ?? null, $u['authResource'] ?? null, $auth === 'token-exchange' ? $bearer : null);
        } catch (ServiceTokenException $e) {
            $this->logger->warning('service token unavailable', array_filter(['upstream' => $service, 'auth' => $auth, 'failure' => $e->failure, 'oauthError' => $e->oauthError]));
            throw new UpstreamException('upstream_unavailable', $service, null, $e);
        }
        return $r->withToken($token);
    }

    public function to(string $service, ?string $bearer = null): PendingRequest
    {
        $u = $this->settings->upstreams[$service] ?? throw new UpstreamException('unknown_service', $service);
        $options = ['allow_redirects' => false, 'verify' => $u['caFile'] ?? true];
        if ($u['certFile'] !== null && $u['keyFile'] !== null) {
            $options['cert'] = $u['certFile'];
            $options['ssl_key'] = $u['keyFile'];
        }
        $headers = array_filter(['X-Correlation-ID' => Correlation::current(), 'traceparent' => Correlation::traceparent()]);
        $r = Http::baseUrl(($u['tls'] ? 'https' : 'http') . "://{$u['host']}:{$u['port']}{$u['prefix']}")->acceptJson()->withOptions($options)->withHeaders($headers)
            ->connectTimeout(2)->timeout(5);
        return $this->authorize($service, $u, $r, $bearer);
    }

    /** @param array<string, mixed> $options query (GET) or json body, headers */
    public function send(string $service, string $method, string $path, array $options = [], ?string $bearer = null): Response
    {
        if (!str_starts_with($path, '/') || str_contains($path, '://')) {
            throw new UpstreamException('upstream_policy', $service);
        }
        // an upstream with service credentials gets the service (or exchanged) token only: an Authorization header of the application is refused
        if (($this->settings->upstreams[$service]['auth'] ?? 'none') !== 'none' && isset(array_change_key_case($options['headers'] ?? [])['authorization'])) {
            throw new UpstreamException('upstream_policy', $service);
        }
        $m = strtoupper($method);
        // the client span: the traceparent sent to the service (see to()) is this span's
        $span = Tracing::client($service, $m, $path);
        $prev = Correlation::swapTraceparent($span->traceparent());
        try {
            $res = $this->attempt($service, $m, $path, $options, $bearer);
            $span->end($res->status());
        } catch (\Throwable $e) {
            $span->end(null, null, true);
            throw $e;
        } finally {
            Correlation::swapTraceparent($prev);
        }
        return $res;
    }

    /** The state of the circuit breaker of a service in this process: state (closed | open | half_open), consecutiveFailures, opens, retries. */
    public function circuitState(string $service): array
    {
        return CircuitBreaker::snapshot($service);
    }

    /** @param array<string, mixed> $options false when the body is a stream (it cannot be sent again) */
    private static function replayable(array $options): bool
    {
        $streams = [$options['body'] ?? null, ...array_map(fn ($part) => is_array($part) ? ($part['contents'] ?? null) : null, (array) ($options['multipart'] ?? []))];
        foreach ($streams as $b) {
            if (is_resource($b) || $b instanceof StreamInterface) {
                return false;
            }
        }
        return true;
    }

    /** Retry-After of an answer in seconds (delta-seconds or an HTTP-date); null when absent or unparseable. */
    private static function retryAfter(Response $res): ?float
    {
        $h = trim($res->header('Retry-After'));
        if ($h === '') {
            return null;
        }
        if (preg_match('/^\d{1,9}$/D', $h) === 1) {
            return (float) $h;
        }
        $t = \DateTimeImmutable::createFromFormat('D, d M Y H:i:s \G\M\T', $h, new \DateTimeZone('UTC'));
        return $t === false ? null : max(0.0, $t->getTimestamp() - microtime(true));
    }

    /** @param array<string, mixed> $options */
    private function attempt(string $service, string $m, string $path, array $options, ?string $bearer): Response
    {
        $u = $this->settings->upstreams[$service] ?? throw new UpstreamException('unknown_service', $service);
        $retry = ($u['retry'] ?? []) + ['maxAttempts' => 2, 'backoffMs' => 100, 'maxBackoffMs' => 2000, 'nonIdempotent' => false];
        $circuit = ($u['circuit'] ?? []) + ['enabled' => false, 'failureThreshold' => 5, 'openMs' => 30000, 'halfOpenProbes' => 1];
        $keyed = isset(array_change_key_case($options['headers'] ?? [])['idempotency-key']);
        $retriable = (in_array($m, ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE'], true) || (in_array($m, ['POST', 'PATCH'], true) && $retry['nonIdempotent'] && $keyed))
            && self::replayable($options);
        $deadline = microtime(true) + $retry['maxAttempts'] * self::ATTEMPT_SECONDS;
        $res = null;
        $failure = null;
        for ($attempt = 1; ; $attempt++) {
            $probe = false;
            if ($circuit['enabled'] && ($wait = CircuitBreaker::acquire($service, $circuit, $probe, $this->logger)) !== null) {
                if ($attempt === 1) {
                    throw new UpstreamException('upstream_unavailable', $service, null, null, true, $wait);
                }
                break; // the circuit opened during the retries: the last failure is the answer
            }
            $res = null;
            $failure = null;
            try {
                $res = $this->to($service, $bearer)->withHeaders($options['headers'] ?? [])->send($m, ltrim($path, '/'), array_diff_key($options, ['headers' => true]));
            } catch (ConnectionException $e) {
                if ($circuit['enabled']) {
                    CircuitBreaker::failure($service, $circuit, $probe, $this->logger);
                }
                $msg = strtolower($e->getMessage());
                if (str_contains($msg, 'ssl') || str_contains($msg, 'certificate')) {
                    throw new UpstreamException('upstream_tls', $service, null, $e);
                }
                $failure = new UpstreamException(str_contains($msg, 'timed out') ? 'upstream_timeout' : 'upstream_unavailable', $service, null, $e);
            } catch (\Throwable $e) {
                // nothing was sent (policy refusal, service token unavailable...): not recorded
                if ($circuit['enabled']) {
                    CircuitBreaker::release($service, $probe);
                }
                throw $e;
            }
            if ($res !== null) {
                if ($circuit['enabled']) {
                    $res->status() >= 500 ? CircuitBreaker::failure($service, $circuit, $probe, $this->logger) : CircuitBreaker::success($service, $circuit, $probe, $this->logger);
                }
                if (!in_array($res->status(), [502, 503, 504], true)) {
                    break;
                }
            }
            if (!$retriable || $attempt >= $retry['maxAttempts'] || ($circuit['enabled'] && CircuitBreaker::snapshot($service)['state'] === CircuitBreaker::OPEN)) {
                break;
            }
            // exponential backoff with full jitter; a Retry-After of a 502/503/504 answer replaces it (honoured exactly)
            $delay = ($res !== null ? self::retryAfter($res) : null)
                ?? random_int(0, min($retry['maxBackoffMs'], $retry['backoffMs'] * 2 ** ($attempt - 1)) * 1000) / 1_000_000;
            if (microtime(true) + $delay > $deadline) {
                break;
            }
            $this->logger->debug('upstream call retried', array_filter(['upstream' => $service, 'attempt' => $attempt + 1, 'status' => $res?->status(), 'delayMs' => (int) round($delay * 1000)]));
            CircuitBreaker::retried($service);
            usleep((int) round($delay * 1_000_000));
        }
        if ($res === null) {
            throw $failure;
        }
        if (strlen($res->body()) > self::MAX_RESPONSE_BYTES) {
            throw new UpstreamException('upstream_response_too_large', $service);
        }
        $s = $res->status();
        if ($s >= 400) {
            throw new UpstreamException(match (true) { $s === 404 => 'upstream_not_found', $s === 409 => 'upstream_conflict', $s === 503 => 'upstream_unavailable', $s === 504 => 'upstream_timeout', $s < 500 => 'upstream_rejected', default => 'bad_gateway' }, $service, $s);
        }
        return $res;
    }

    public function get(string $service, string $path, array $query = []): mixed
    {
        return $this->send($service, 'GET', $path, $query ? ['query' => $query] : [])->json();
    }

    public function post(string $service, string $path, mixed $body = null, array $headers = []): mixed
    {
        return $this->send($service, 'POST', $path, ['json' => $body, 'headers' => $headers])->json();
    }
}
