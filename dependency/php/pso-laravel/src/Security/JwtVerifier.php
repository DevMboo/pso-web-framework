<?php

declare(strict_types=1);

namespace Pso\Security;

use Firebase\JWT\JWK;
use Firebase\JWT\JWT;
use Firebase\JWT\Key;
use Pso\Settings\JwtSettings;

/**
 * Bearer-token validation with the rules of every PSO runtime: asymmetric algorithms from an allow-list, a key the JWKS publishes under the
 * token's kid (never "try every key"), exact issuer, audience (string or list), exp required, not-before, a non-empty sub, bounded clock
 * skew, tokens over 8 KiB refused unparsed. Scopes = scope ∪ scp; roles from the claim PSO_JWT_ROLES_CLAIM names (dotted path).
 * Cryptography is firebase/php-jwt; without configuration every token is refused. Then, when configured, the revocation list and RFC 7662
 * introspection (TokenChecks).
 */
final class JwtVerifier
{
    public const MAX_TOKEN_BYTES = 8192;

    /** @var array<string, Key>|null */
    private ?array $keys = null;
    private float $loadedAt = 0.0;
    private float $lastTry = 0.0;
    /** @var callable(): array<string, mixed> */
    private $fetch;

    private readonly ?TokenChecks $checks;

    /**
     * @param (callable(): array<string, mixed>)|null $fetch the JWKS document (tests); default: JwksClient over HTTPS with the access policy
     * @param TokenChecks|null $checks the revocation list and introspection; default: from the settings (none when not configured)
     */
    public function __construct(private readonly JwtSettings $cfg, ?callable $fetch = null, ?TokenChecks $checks = null)
    {
        $this->fetch = $fetch ?? fn (): array => (new JwksClient($cfg))->fetch();
        $this->checks = $checks ?? TokenChecks::fromSettings($cfg);
    }

    public function verifyHeader(?string $authorization): Principal
    {
        if ($authorization === null || $authorization === '') {
            throw new AuthenticationFailed('missing');
        }
        if (strlen($authorization) > self::MAX_TOKEN_BYTES + 7) {
            throw new AuthenticationFailed('token_too_large');
        }
        $parts = explode(' ', $authorization, 2);
        if (count($parts) !== 2 || strtolower($parts[0]) !== 'bearer' || trim($parts[1]) === '' || str_contains(trim($parts[1]), ' ')) {
            throw new AuthenticationFailed('malformed');
        }
        return $this->verify(trim($parts[1]));
    }

    /** @return array<string, Key> */
    private function keys(string $kid): array
    {
        $stale = microtime(true) - $this->loadedAt > 3600;
        if ($this->keys !== null && isset($this->keys[$kid]) && !$stale) {
            return $this->keys;
        }
        if ($this->keys === null || microtime(true) - $this->lastTry >= 30) {
            $this->lastTry = microtime(true);
            try {
                $doc = ($this->fetch)();
                $doc['keys'] = array_values(array_filter($doc['keys'] ?? [], fn ($k) => is_array($k) && ($k['use'] ?? 'sig') === 'sig' && isset($k['kid'])));
                $this->keys = JWK::parseKeySet($doc);
                $this->loadedAt = microtime(true);
            } catch (\Throwable) {
                $this->keys ??= []; // the token fails as invalid; the next unknown kid retries after the back-off
            }
        }
        return $this->keys;
    }

    public function verify(string $token): Principal
    {
        if (!$this->cfg->configured()) {
            throw new AuthenticationFailed('invalid');
        }
        $segments = explode('.', $token);
        if (count($segments) !== 3) {
            throw new AuthenticationFailed('malformed');
        }
        $header = json_decode((string) JWT::urlsafeB64Decode($segments[0]), true);
        if (!is_array($header)) {
            throw new AuthenticationFailed('malformed');
        }
        $alg = $header['alg'] ?? null;
        $kid = $header['kid'] ?? null;
        if (!is_string($alg) || !in_array($alg, $this->cfg->algorithms, true) || !is_string($kid)) {
            throw new AuthenticationFailed('invalid');
        }
        $keys = $this->keys($kid);
        if (!isset($keys[$kid])) {
            throw new AuthenticationFailed('invalid');
        }
        $previous = JWT::$leeway;
        JWT::$leeway = $this->cfg->clockSkewSeconds;
        try {
            $claims = (array) JWT::decode($token, [$kid => $keys[$kid]]);
        } catch (\Firebase\JWT\ExpiredException) {
            throw new AuthenticationFailed('expired');
        } catch (\Throwable) {
            throw new AuthenticationFailed('invalid');
        } finally {
            JWT::$leeway = $previous;
        }
        $claims = json_decode((string) json_encode($claims), true);
        if (!isset($claims['exp']) || !is_numeric($claims['exp'])) {
            throw new AuthenticationFailed('invalid');
        }
        if (($claims['iss'] ?? null) !== $this->cfg->issuer) {
            throw new AuthenticationFailed('invalid');
        }
        $aud = $claims['aud'] ?? null;
        $auds = is_array($aud) ? array_values(array_filter($aud, 'is_string')) : (is_string($aud) ? [$aud] : []);
        if (!in_array($this->cfg->audience, $auds, true)) {
            throw new AuthenticationFailed('invalid');
        }
        $sub = $claims['sub'] ?? null;
        if (!is_string($sub) || trim($sub) === '') {
            throw new AuthenticationFailed('invalid');
        }
        $this->checks?->check($token, $claims); // after the local validation: revocation list, then introspection
        $scopes = array_values(array_unique(array_merge(self::words($claims['scope'] ?? null), self::words($claims['scp'] ?? null))));
        return new Principal($sub, $claims['iss'], $auds, $scopes, self::roles($claims, $this->cfg->rolesClaim), (float) $claims['exp'], $claims);
    }

    /** @return list<string> */
    public static function words(mixed $v): array
    {
        if (is_string($v)) {
            return array_values(array_filter(preg_split('/[\s,]+/', $v) ?: [], fn ($x) => $x !== ''));
        }
        return is_array($v) ? array_values(array_filter($v, 'is_string')) : [];
    }

    /**
     * @param array<string, mixed> $claims
     * @return list<string>
     */
    public static function roles(array $claims, string $path): array
    {
        $cur = $claims;
        foreach (explode('.', $path) as $part) {
            if (!is_array($cur) || !array_key_exists($part, $cur)) {
                return [];
            }
            $cur = $cur[$part];
        }
        return array_values(array_filter(self::words($cur), fn ($r) => preg_match('/^[A-Za-z0-9:._\/-]{1,100}$/D', $r) === 1));
    }
}
