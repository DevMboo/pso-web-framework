<?php

declare(strict_types=1);

namespace Pso\Settings;

final class JwtSettings
{
    /**
     * @param list<string> $algorithms
     * @param list<string> $privateHosts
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
    ) {
    }

    public function configured(): bool
    {
        return $this->issuer !== '' || $this->audience !== '' || $this->jwksUri !== '';
    }
}
