<?php

declare(strict_types=1);

namespace Pso\Dispatch;

/**
 * Marks an adapter that can schedule delayed redeliveries (retryMode "delayed"): for a Subscription with retryTiers it declares the delay
 * topology and gives each Delivery a retryLater closure. The Dispatcher refuses retryMode "delayed" on any other adapter.
 */
interface DelayedRetry
{
}
