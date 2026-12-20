<?php

declare(strict_types=1);

namespace Pso\Settings;

/**
 * The service's own OAuth 2.0 client at the identity provider (PSO_OAUTH_*): used to obtain service tokens (client credentials, RFC 6749
 * 4.4) and exchanged tokens (RFC 8693) for the upstreams that declare PSO_UPSTREAM_<NAME>_AUTH. The client secret is held here only; it is
 * never part of a message, a log line or a dump of this object.
 */
final class OAuthClientSettings
{
    public const BASIC = 'client_secret_basic';
    public const POST = 'client_secret_post';

    /** @param list<string> $privateHosts host:port approvals for a token endpoint on a private network (https only) */
    public function __construct(
        public readonly string $tokenUri,
        public readonly string $clientId,
        #[\SensitiveParameter] private readonly string $clientSecret,
        public readonly string $authMethod = self::BASIC,
        public readonly int $timeoutMs = 3000,
        public readonly int $refreshSkewSeconds = 30,
        public readonly int $cacheMaxEntries = 1000,
        public readonly ?string $caFile = null,
        public readonly array $privateHosts = [],
    ) {
    }

    public function clientSecret(): string
    {
        return $this->clientSecret;
    }

    /** A stable identity of this configuration (the secret only as a hash). */
    public function fingerprint(): string
    {
        return hash('sha256', implode("\n", [$this->tokenUri, $this->clientId, hash('sha256', $this->clientSecret), $this->authMethod, $this->timeoutMs,
            $this->refreshSkewSeconds, $this->cacheMaxEntries, (string) $this->caFile, implode(',', $this->privateHosts)]));
    }

    /** @return array<string, mixed> */
    public function __debugInfo(): array
    {
        $u = parse_url($this->tokenUri) ?: [];
        return ['tokenEndpoint' => ($u['host'] ?? '') . (isset($u['port']) ? ":{$u['port']}" : '') . ($u['path'] ?? ''), 'clientId' => $this->clientId,
            'clientSecret' => '(set)', 'authMethod' => $this->authMethod, 'timeoutMs' => $this->timeoutMs, 'refreshSkewSeconds' => $this->refreshSkewSeconds,
            'cacheMaxEntries' => $this->cacheMaxEntries, 'caFile' => $this->caFile, 'privateHosts' => $this->privateHosts];
    }
}
