<?php

declare(strict_types=1);

namespace Pso\Dispatch;

final class PublishResult
{
    public function __construct(public readonly string $id, public readonly string $channel, public readonly string $provider, public readonly string $acknowledgement, public readonly ?string $position = null)
    {
    }
}
