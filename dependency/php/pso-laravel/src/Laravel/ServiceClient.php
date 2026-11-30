<?php

declare(strict_types=1);

namespace Pso\Laravel;

use Illuminate\Http\Client\ConnectionException;
use Illuminate\Http\Client\PendingRequest;
use Illuminate\Http\Client\Response;
use Illuminate\Support\Facades\Http;
use Pso\Http\Correlation;
use Pso\Observability\Tracing;
use Pso\Settings\PsoSettings;

/**
 * Calls to the other services of the workspace by name (PSO_UPSTREAM_<NAME>), on Laravel's HTTP client: TLS verified against the workspace
 * authority, mutual TLS with the service's certificate when configured, correlation id and trace context propagated, bounded time and size,
 * no redirects, idempotent requests (and POSTs with an Idempotency-Key) retried once on a connection failure. A failure is an
 * UpstreamException whose kind is a PSO problem kind.
 */
final class ServiceClient
{
    private const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

    public function __construct(private readonly PsoSettings $settings)
    {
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
        return $bearer !== null ? $r->withToken($bearer) : $r;
    }

    /** @param array<string, mixed> $options query (GET) or json body, headers */
    public function send(string $service, string $method, string $path, array $options = [], ?string $bearer = null): Response
    {
        if (!str_starts_with($path, '/') || str_contains($path, '://')) {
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

    /** @param array<string, mixed> $options */
    private function attempt(string $service, string $m, string $path, array $options, ?string $bearer): Response
    {
        $retriable = in_array($m, ['GET', 'HEAD', 'PUT', 'DELETE'], true) || isset(array_change_key_case($options['headers'] ?? [])['idempotency-key']);
        for ($attempt = 1; ; $attempt++) {
            try {
                $res = $this->to($service, $bearer)->withHeaders($options['headers'] ?? [])->send($m, ltrim($path, '/'), array_diff_key($options, ['headers' => true]));
                break;
            } catch (ConnectionException $e) {
                $msg = strtolower($e->getMessage());
                if (str_contains($msg, 'ssl') || str_contains($msg, 'certificate')) {
                    throw new UpstreamException('upstream_tls', $service, null, $e);
                }
                if (!$retriable || $attempt >= 2) {
                    throw new UpstreamException(str_contains($msg, 'timed out') ? 'upstream_timeout' : 'upstream_unavailable', $service, null, $e);
                }
                usleep(100_000);
            }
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
