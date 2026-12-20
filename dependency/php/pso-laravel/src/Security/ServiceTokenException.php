<?php

declare(strict_types=1);

namespace Pso\Security;

/**
 * A service token could not be obtained. $failure is a stable code (timeout, network, tls, redirect, status_<n>, invalid_response,
 * token_type, too_large, blocked_address, dns); $oauthError is the IdP's RFC 6749 "error" code when it answered one. The message never
 * contains a token, the client secret or the IdP's error_description.
 */
final class ServiceTokenException extends \RuntimeException
{
    public function __construct(public readonly string $failure, public readonly ?string $oauthError = null)
    {
        parent::__construct("the service token request failed: {$failure}" . ($oauthError !== null ? " ({$oauthError})" : ''));
    }
}
