<?php

declare(strict_types=1);

namespace Pso\Laravel;

/** A failed call to another service; $kind is a PSO problem kind, so letting it propagate answers the right problem. */
final class UpstreamException extends \RuntimeException
{
    public function __construct(public readonly string $kind, public readonly string $service, public readonly ?int $upstreamStatus = null, ?\Throwable $previous = null)
    {
        parent::__construct("{$kind} ({$service})", 0, $previous);
    }
}
