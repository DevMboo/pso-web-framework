<?php

declare(strict_types=1);

namespace Pso\Settings;

final class JwtSettings
{
    /**
     * @param list<string> $algorithms
     * @param list<string> $privateHosts
     * @param string|null $revocationFile PSO_JWT_REVOCATION_FILE: the operator's revocation list (jti and subject cut-offs)
     * @param int $revocationReloadSeconds PSO_JWT_REVOCATION_RELOAD_SECONDS: how often the file's modification time is checked
     * @param IntrospectionSettings|null $introspection PSO_JWT_INTROSPECTION_*: RFC 7662 introspection after the local checks
     */
    public function __construct(
        public readonly string $issuer,
        public readonly string $audience,
        public readonly string $jwksUri,
        public readonly array $algorithms = ['ES256', 'RS256'],
        public readonly ?string $caFile = null,
        public readonly array $privateHosts = [],
        public readonly string $rolesClaim = 'roles',
        public readonly int $clockSkewSeconds = 30,
        public readonly ?string $revocationFile = null,
        public readonly int $revocationReloadSeconds = 5,
        public readonly ?IntrospectionSettings $introspection = null,
    ) {
    }

    public function configured(): bool
    {
        return $this->issuer !== '' || $this->audience !== '' || $this->jwksUri !== '';
    }
}
