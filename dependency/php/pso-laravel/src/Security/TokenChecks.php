<?php

declare(strict_types=1);

namespace Pso\Security;

use Psr\Log\LoggerInterface;
use Psr\Log\NullLogger;
use Pso\Settings\IntrospectionSettings;
use Pso\Settings\JwtSettings;

/**
 * The opt-in checks after the local JWT validation: the revocation list (PSO_JWT_REVOCATION_FILE), then RFC 7662 introspection
 * (PSO_JWT_INTROSPECTION_URI). A rejection is the ordinary AuthenticationFailed (the caller gets the same 401 as for a bad token); the reason
 * (revoked, inactive, introspection_unavailable) goes only to the log. Tokens and the client secret are never logged.
 *
 * Introspection: active and inactive answers are cached (bounded, never beyond the token's exp); failures are never cached. On a failure the
 * token is refused (PSO_JWT_INTROSPECTION_ON_FAILURE=closed, the default) or accepted with a warning (open); an inactive answer is always
 * refused.
 */
final class TokenChecks
{
    /** @var array<string, self> one instance per configuration and process, so a long-running worker keeps its cache and list */
    private static array $shared = [];

    /** @var callable(): float */
    private $clock;
    /** @var callable(string): array<string, mixed> */
    private $introspect;
    private readonly ?IntrospectionCache $cache;

    /**
     * @param (callable(): float)|null $clock seconds (tests); default microtime(true)
     * @param (callable(string): array<string, mixed>)|null $introspect default: IntrospectionClient over HTTP
     */
    public function __construct(
        private readonly ?RevocationFile $revocation,
        private readonly ?IntrospectionSettings $introspection,
        private readonly LoggerInterface $logger = new NullLogger(),
        ?callable $clock = null,
        ?callable $introspect = null,
    ) {
        $this->clock = $clock ?? static fn (): float => microtime(true);
        $this->cache = $introspection !== null ? new IntrospectionCache($introspection->cacheMaxEntries, $this->clock) : null;
        $this->introspect = $introspect ?? ($introspection !== null ? (new IntrospectionClient($introspection))->introspect(...) : static fn (): array => []);
    }

    /**
     * null when neither check is configured.
     *
     * @param (callable(): float)|null $clock
     * @throws \InvalidArgumentException when the revocation file is missing or invalid
     */
    public static function fromSettings(JwtSettings $cfg, ?LoggerInterface $logger = null, ?callable $clock = null): ?self
    {
        if ($cfg->revocationFile === null && $cfg->introspection === null) {
            return null;
        }
        $logger ??= new NullLogger();
        $revocation = $cfg->revocationFile !== null ? new RevocationFile($cfg->revocationFile, $cfg->revocationReloadSeconds, $clock, $logger) : null;
        return new self($revocation, $cfg->introspection, $logger, $clock);
    }

    /** The process-wide instance for this configuration (what the Laravel service provider uses). */
    public static function shared(JwtSettings $cfg, ?LoggerInterface $logger = null): ?self
    {
        if ($cfg->revocationFile === null && $cfg->introspection === null) {
            return null;
        }
        $id = hash('sha256', implode("\n", [(string) $cfg->revocationFile, $cfg->revocationReloadSeconds, $cfg->introspection?->fingerprint() ?? '']));
        return self::$shared[$id] ??= self::fromSettings($cfg, $logger);
    }

    public function cache(): ?IntrospectionCache
    {
        return $this->cache;
    }

    /**
     * @param array<string, mixed> $claims the claims of the locally validated token
     * @throws AuthenticationFailed revoked | inactive | introspection_unavailable
     */
    public function check(string $token, array $claims): void
    {
        if ($this->revocation !== null && $this->revocation->current()->revoked($claims)) {
            $this->refuse('revoked', $claims);
        }
        if ($this->introspection === null || $this->cache === null) {
            return;
        }
        $key = IntrospectionCache::key($token);
        $cached = $this->cache->get($key);
        if ($cached === true) {
            return;
        }
        if ($cached === false) {
            $this->refuse('inactive', $claims);
        }
        try {
            $answer = ($this->introspect)($token);
        } catch (\Throwable $e) {
            if ($this->introspection->failOpen()) {
                $this->logger->warning('PSO token introspection failed: the locally validated token is accepted (PSO_JWT_INTROSPECTION_ON_FAILURE=open)',
                    ['pso.auth.reason' => 'introspection_unavailable', 'pso.introspection.error' => $e->getMessage()]);
                return;
            }
            $this->logger->warning('PSO token introspection failed: the token is refused', ['pso.auth.reason' => 'introspection_unavailable', 'pso.introspection.error' => $e->getMessage()]);
            throw new AuthenticationFailed('introspection_unavailable');
        }
        $sub = $answer['sub'] ?? null;
        $active = $answer['active'] === true && !(is_string($sub) && $sub !== ($claims['sub'] ?? null));
        $now = ($this->clock)();
        $tokenExp = is_numeric($claims['exp'] ?? null) ? (float) $claims['exp'] : $now;
        $ttl = $active
            ? min((float) $this->introspection->cacheTtlSeconds, $tokenExp - $now, is_int($answer['exp'] ?? null) || is_float($answer['exp'] ?? null) ? (float) $answer['exp'] - $now : INF)
            : min((float) $this->introspection->negativeCacheTtlSeconds, $tokenExp - $now);
        if ($ttl > 0) {
            $this->cache->put($key, $active, $now + $ttl);
        }
        if (!$active) {
            $this->refuse('inactive', $claims);
        }
    }

    /** @param array<string, mixed> $claims */
    private function refuse(string $reason, array $claims): never
    {
        $this->logger->info('PSO token refused', ['pso.auth.reason' => $reason]);
        throw new AuthenticationFailed($reason);
    }
}
