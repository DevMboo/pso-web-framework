<?php

declare(strict_types=1);

namespace Pso\Security;

/** reason: missing | malformed | token_too_large | expired | invalid (never more detail to the caller). */
final class AuthenticationFailed extends \RuntimeException
{
    public function __construct(public readonly string $reason)
    {
        parent::__construct($reason);
    }
}
