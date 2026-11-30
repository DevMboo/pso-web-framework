<?php

declare(strict_types=1);

namespace Pso\Dispatch;

final class Subscription
{
    /** @param \Closure(Delivery): void $onMessage */
    public function __construct(public readonly string $channel, public readonly string $group, public readonly \Closure $onMessage)
    {
    }
}
