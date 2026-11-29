<?php

declare(strict_types=1);

namespace Pso\Dispatch;

/** A validated, canonical message ready to be sent (what the transactional outbox stores). */
final class PreparedEvent
{
    public function __construct(public readonly Envelope $envelope, public readonly string $channel, public readonly ?string $key, public readonly string $body)
    {
    }
}
