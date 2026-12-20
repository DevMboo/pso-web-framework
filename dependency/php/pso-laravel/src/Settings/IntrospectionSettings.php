<?php

declare(strict_types=1);

namespace Pso\Settings;

/**
 * RFC 7662 token introspection (PSO_JWT_INTROSPECTION_*): opt-in, run after the local JWT validation and the revocation list. The client
 * secret is held here only; it is never part of a message, a log line or a dump of this object.
 */
final class IntrospectionSettings
{
    public const CLOSED = 'closed';
    public const OPEN = 'open';

    /** @param list<string> $privateHosts host:port approvals for an endpoint on a private network (https only) */
    public function __construct(
        public readonly string $uri,
        public readonly string $clientId,
        #[\SensitiveParameter] private readonly string $clientSecret,
        public readonly int $timeoutMs = 2000,
        public readonly int $cacheTtlSeconds = 60,
        public readonly int $negativeCacheTtlSeconds = 300,
        public readonly int $cacheMaxEntries = 10000,
        public readonly string $onFailure = self::CLOSED,
        public readonly ?string $caFile = null,
        public readonly array $privateHosts = [],
    ) {
    }

    public function clientSecret(): string
    {
        return $this->clientSecret;
    }

    public function failOpen(): bool
    {
        return $this->onFailure === self::OPEN;
    }

    /** A stable identity of this configuration (the secret only as a hash). */
    public function fingerprint(): string
    {
        return hash('sha256', implode("\n", [$this->uri, $this->clientId, hash('sha256', $this->clientSecret), $this->timeoutMs, $this->cacheTtlSeconds,
            $this->negativeCacheTtlSeconds, $this->cacheMaxEntries, $this->onFailure, (string) $this->caFile, implode(',', $this->privateHosts)]));
    }

    /** @return array<string, mixed> */
    public function __debugInfo(): array
    {
        return ['uri' => $this->uri, 'clientId' => $this->clientId, 'clientSecret' => '[redacted]', 'timeoutMs' => $this->timeoutMs,
            'cacheTtlSeconds' => $this->cacheTtlSeconds, 'negativeCacheTtlSeconds' => $this->negativeCacheTtlSeconds, 'cacheMaxEntries' => $this->cacheMaxEntries,
            'onFailure' => $this->onFailure, 'caFile' => $this->caFile, 'privateHosts' => $this->privateHosts];
    }
}
