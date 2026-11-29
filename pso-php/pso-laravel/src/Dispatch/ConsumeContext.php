<?php

declare(strict_types=1);

namespace Pso\Dispatch;

/** What a handler learns besides the payload. $verifiedSource is set ONLY when the publisher's signature verified: never authorize on $envelope->source. */
final class ConsumeContext
{
    public function __construct(public readonly Envelope $envelope, public readonly int $attempt, public readonly string $group, public readonly ?string $verifiedSource)
    {
    }
}
