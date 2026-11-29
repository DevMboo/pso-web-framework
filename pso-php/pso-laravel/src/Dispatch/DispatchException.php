<?php

declare(strict_types=1);

namespace Pso\Dispatch;

/** A Dispatch failure with a stable code (the PSO_DISPATCH_* codes of every runtime). Messages never contain payloads or keys. */
final class DispatchException extends \RuntimeException
{
    public function __construct(public readonly string $codeName, string $message, ?\Throwable $previous = null)
    {
        parent::__construct($message, 0, $previous);
    }
}
