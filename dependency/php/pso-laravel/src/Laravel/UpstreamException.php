<?php

declare(strict_types=1);

namespace Pso\Laravel;

/**
 * A failed call to another service; $kind is a PSO problem kind, so letting it propagate answers the right problem. $circuitOpen is true when
 * the call failed fast because the circuit breaker of the service is open (kind upstream_unavailable, nothing was sent); $retryAfterSeconds is
 * then the time until the circuit half-opens (rounded up, at least 1).
 */
final class UpstreamException extends \RuntimeException
{
    public function __construct(public readonly string $kind, public readonly string $service, public readonly ?int $upstreamStatus = null, ?\Throwable $previous = null,
        public readonly bool $circuitOpen = false, public readonly ?int $retryAfterSeconds = null)
    {
        parent::__construct($circuitOpen ? "{$kind} ({$service}, circuit open)" : "{$kind} ({$service})", 0, $previous);
    }
}
