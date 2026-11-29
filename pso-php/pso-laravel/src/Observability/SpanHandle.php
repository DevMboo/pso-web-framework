<?php

declare(strict_types=1);

namespace Pso\Observability;

use OpenTelemetry\API\Trace\SpanInterface;
use OpenTelemetry\API\Trace\StatusCode;
use OpenTelemetry\Context\ScopeInterface;

/** One active span: its W3C traceparent (what goes on the wire and in the envelope) and how it ends. */
final class SpanHandle
{
    private bool $ended = false;

    public function __construct(private readonly SpanInterface $span, private readonly ScopeInterface $scope, private readonly string $kind, private readonly string $method)
    {
    }

    public function traceparent(): string
    {
        $c = $this->span->getContext();
        return sprintf('00-%s-%s-%s', $c->getTraceId(), $c->getSpanId(), $c->isSampled() ? '01' : '00');
    }

    public function traceId(): string
    {
        return $this->span->getContext()->getTraceId();
    }

    /** Ends the span once: the HTTP status and route template of a server span, the status of a client span, or a failure. */
    public function end(?int $status = null, ?string $route = null, bool $failed = false): void
    {
        if ($this->ended) {
            return;
        }
        $this->ended = true;
        if ($route !== null && $route !== '' && $this->kind === 'server') {
            $this->span->setAttribute('http.route', $route);
            $this->span->updateName("{$this->method} {$route}");
        }
        if ($status !== null) {
            $this->span->setAttribute('http.response.status_code', $status);
        }
        if ($failed || ($status !== null && $status >= 500)) {
            $this->span->setStatus(StatusCode::STATUS_ERROR);
        }
        $this->scope->detach();
        $this->span->end();
    }
}
