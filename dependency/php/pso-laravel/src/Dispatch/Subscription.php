<?php

declare(strict_types=1);

namespace Pso\Dispatch;

final class Subscription
{
    /**
     * @param \Closure(Delivery): void $onMessage
     * @param list<int> $retryTiers the delays (ms) of the delayed-redelivery tiers to declare; empty = inline retries
     */
    public function __construct(public readonly string $channel, public readonly string $group, public readonly \Closure $onMessage, public readonly array $retryTiers = [])
    {
    }
}
