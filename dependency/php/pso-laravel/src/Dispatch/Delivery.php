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
     * @param (\Closure(array<string, string>, int): void)|null $retryLater delayed redelivery (subscriptions with retryTiers): hands the
     *        message to the broker's delay topology with these headers after the delay (ms) and, only once the broker accepted it,
     *        acknowledges this delivery; it throws when scheduling failed
     */
    public function __construct(public readonly string $channel, public readonly string $body, public readonly array $headers, public readonly \Closure $ack, public readonly \Closure $nack,
        public readonly ?\Closure $retryLater = null)
    {
    }
}
