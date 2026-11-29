<?php

declare(strict_types=1);

namespace Pso\Laravel\Http;

use Closure;
use Illuminate\Http\Request;
use Psr\Log\LoggerInterface;
use Pso\Http\Correlation;
use Pso\Observability\Tracing;
use Pso\Laravel\Metrics;
use Pso\Laravel\ProblemRendering;
use Pso\RateLimit\TokenBuckets;
use Pso\Settings\PsoSettings;
use Symfony\Component\HttpFoundation\Response;

/** The PSO request pipeline (first global middleware): correlation and trace context, limits, security headers, access log, metrics. */
final class PsoRequest
{
    private const UNLIMITED = ['health/live', 'health/ready', 'metrics'];

    public function __construct(private readonly PsoSettings $settings, private readonly TokenBuckets $buckets, private readonly Metrics $metrics, private readonly LoggerInterface $log)
    {
    }

    public function handle(Request $request, Closure $next): Response
    {
        $started = microtime(true);
        $cid = Correlation::accept($request->header($this->settings->correlationHeader));
        $path = trim($request->path(), '/');
        // the request's span, child of the caller's traceparent: log lines, outgoing calls and published events carry it
        $span = Tracing::server($request->method(), '/' . $path, ['traceparent' => $request->header('traceparent'), 'tracestate' => $request->header('tracestate')]);
        Correlation::begin($cid, $span->traceparent());
        $status = 500;
        $template = null;
        try {
            if ((int) $request->header('Content-Length', '0') > $this->settings->maxBodyBytes) {
                $response = ProblemRendering::response($request, 'payload_too_large');
            } elseif ($this->settings->rateLimit['enabled'] && !in_array($path, self::UNLIMITED, true)) {
                $ip = TokenBuckets::clientAddress((string) $request->server('REMOTE_ADDR', '0.0.0.0'), $request->headers->all('x-forwarded-for'), $this->settings->rateLimit['trustedProxies']);
                $r = $this->settings->rateLimit;
                $d = $this->buckets->check("ip:{$ip}", $r['limit'], $r['windowSeconds'], $r['burst']);
                $response = $d['allowed'] ? null : ProblemRendering::response($request, 'too_many_requests', null, [], ['Retry-After' => (string) max(1, $d['retryAfter']), 'RateLimit-Limit' => (string) $d['limit']]);
            } else {
                $response = null;
            }
            $response ??= $next($request);
            $h = $response->headers;
            $h->set($this->settings->correlationHeader, $cid);
            $h->remove('Server');
            $h->remove('X-Powered-By');
            foreach (['X-Content-Type-Options' => 'nosniff', 'Referrer-Policy' => 'no-referrer', 'X-Frame-Options' => 'DENY'] as $k => $v) {
                if (!$h->has($k)) {
                    $h->set($k, $v);
                }
            }
            if (!$h->hasCacheControlDirective('no-store') && !$h->hasCacheControlDirective('max-age')) {
                $h->set('Cache-Control', 'no-store');
            }
            $route = $request->route()?->uri();
            $status = $response->getStatusCode();
            $template = $route !== null ? '/' . ltrim($route, '/') : null;
            $this->metrics->request($request->method(), $route !== null ? '/' . ltrim($route, '/') : ($status === 404 ? '(unmatched)' : '/' . $path), $status, microtime(true) - $started);
            if (!in_array($path, self::UNLIMITED, true)) {
                $this->log->info('request', ['method' => $request->method(), 'path' => '/' . $path, 'status' => $status, 'durationMs' => round((microtime(true) - $started) * 1000, 1)]);
            }
            return $response;
        } finally {
            $span->end($status, $template);
            Correlation::end();
        }
    }

    /** After the response is sent: the spans of this request are exported (never delays the response). */
    public function terminate(): void
    {
        Tracing::flush();
    }
}
