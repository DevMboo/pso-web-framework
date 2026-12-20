<?php

declare(strict_types=1);

namespace Pso\Security;

/**
 * reason: missing | malformed | token_too_large | expired | invalid | revoked | inactive | introspection_unavailable (never more detail to the
 * caller: every reason but missing is the same 401 invalid_token).
 */
final class AuthenticationFailed extends \RuntimeException
{
    public function __construct(public readonly string $reason)
    {
        parent::__construct($reason);
    }
}
