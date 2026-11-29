<?php

declare(strict_types=1);

namespace Pso\Dispatch;

/** A channel event was refused before anything was sent (the PSO_CHANNEL_* codes of the Spring starter). */
final class ChannelPublishException extends \RuntimeException
{
    public function __construct(public readonly string $codeName, string $message, ?\Throwable $previous = null)
    {
        parent::__construct($message, 0, $previous);
    }
}
