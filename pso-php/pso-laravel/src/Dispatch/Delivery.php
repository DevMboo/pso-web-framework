<?php

declare(strict_types=1);

namespace Pso\Dispatch;

/** One received message; acknowledged only after it was handled or dead-lettered. */
final class Delivery
{
    /**
     * @param array<string, string> $headers
     * @param \Closure(): void $ack
     * @param \Closure(): void $nack
     */
    public function __construct(public readonly string $channel, public readonly string $body, public readonly array $headers, public readonly \Closure $ack, public readonly \Closure $nack)
    {
    }
}
