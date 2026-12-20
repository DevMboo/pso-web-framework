<?php

declare(strict_types=1);

namespace Pso\Security;

use Pso\Settings\OAuthClientSettings;

/**
 * Service tokens for outbound calls: OAuth 2.0 client credentials (RFC 6749 4.4) and token exchange (RFC 8693) at PSO_OAUTH_TOKEN_URI.
 *
 * Request: POST, form-urlencoded (space as +), Accept: application/json, client_secret_basic (Basic over the form-urlencoded id and secret,
 * RFC 6749 2.3.1) or client_secret_post, under the introspection access policy (blocked addresses unless approved in
 * PSO_OAUTH_PRIVATE_HOSTS, connection pinned to the checked address), no redirects, PSO_OAUTH_TIMEOUT_MS for the whole exchange, 64 KiB
 * response limit. Accepted: HTTP 200, a JSON object with a Bearer access_token; expires_in absent = 60 s.
 *
 * Cache: key = SHA-256 of (grant, scope, audience, resource[, subject token]) (never a raw token), an entry served only while
 * now < expiry - PSO_OAUTH_REFRESH_SKEW_SECONDS (never stale), an exchanged token capped at the subject token's exp, at most
 * PSO_OAUTH_CACHE_MAX_ENTRIES entries (expired first, then the oldest). Failures are not cached.
 *
 * In-process: shared by the requests one PHP process serves (a long-running worker: pso:work, queue workers, Octane). Under PHP-FPM the
 * process state is reset after each request, so a token is reused only within one request. Single flight is per process only: PHP runs
 * one request at a time per process, so a process never has two concurrent requests for the same key; separate workers do not share.
 */
final class ServiceTokens
{
    public const CLIENT_CREDENTIALS = 'client_credentials';
    public const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
    public const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
    public const MAX_RESPONSE_BYTES = 65536;
    private const DEFAULT_LIFETIME = 60;

    /** @var array<string, self> one instance per configuration and process */
    private static array $shared = [];

    /** @var array<string, array{0: string, 1: float}> key => [token, expiry in seconds]; insertion order = age */
    private array $entries = [];
    /** @var callable(): float */
    private $clock;

    /** @param (callable(): float)|null $clock seconds (tests); default microtime(true) */
    public function __construct(private readonly OAuthClientSettings $cfg, ?callable $clock = null)
    {
        $this->clock = $clock ?? static fn (): float => microtime(true);
    }

    /** The process-wide instance for this configuration (what the service client uses by default). */
    public static function shared(OAuthClientSettings $cfg): self
    {
        return self::$shared[$cfg->fingerprint()] ??= new self($cfg);
    }

    public function size(): int
    {
        return count($this->entries);
    }

    /**
     * A client-credentials token (no subject) or an exchanged token for $subjectToken.
     *
     * @throws ServiceTokenException
     */
    public function token(string $grant, ?string $scope = null, ?string $audience = null, ?string $resource = null, #[\SensitiveParameter] ?string $subjectToken = null): string
    {
        if ($grant === self::TOKEN_EXCHANGE && ($subjectToken === null || $subjectToken === '')) {
            throw new \InvalidArgumentException('token exchange needs the subject token');
        }
        $key = hash('sha256', json_encode([$grant, $scope, $audience, $resource, $grant === self::TOKEN_EXCHANGE ? $subjectToken : null], JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES));
        $now = ($this->clock)();
        $skew = (float) $this->cfg->refreshSkewSeconds;
        $hit = $this->entries[$key] ?? null;
        if ($hit !== null) {
            if ($now < $hit[1] - $skew) {
                return $hit[0];
            }
            unset($this->entries[$key]); // refresh before expiry; an expired token is never served
        }
        $form = $grant === self::TOKEN_EXCHANGE
            ? ['grant_type' => $grant, 'subject_token' => $subjectToken, 'subject_token_type' => self::ACCESS_TOKEN_TYPE, 'audience' => $audience, 'resource' => $resource, 'scope' => $scope]
            : ['grant_type' => $grant, 'scope' => $scope, 'audience' => $audience, 'resource' => $resource];
        [$token, $lifetime] = $this->request(array_filter($form, static fn ($v) => $v !== null));
        $expiry = $now + $lifetime;
        if ($grant === self::TOKEN_EXCHANGE && ($exp = self::subjectExpiry((string) $subjectToken)) !== null) {
            $expiry = min($expiry, $exp);
        }
        if ($expiry - $skew > $now) {
            $this->store($key, $token, $expiry, $now);
        }
        return $token; // a lifetime within the skew: used for this call, not cached
    }

    private function store(string $key, string $token, float $expiry, float $now): void
    {
        if (count($this->entries) >= $this->cfg->cacheMaxEntries) {
            foreach ($this->entries as $k => $e) {
                if ($now >= $e[1]) {
                    unset($this->entries[$k]);
                }
            }
            while (count($this->entries) >= $this->cfg->cacheMaxEntries) {
                unset($this->entries[array_key_first($this->entries)]);
            }
        }
        $this->entries[$key] = [$token, $expiry];
    }

    /** The exp of a JWT subject token, read without verification (the inbound authentication verified it); null when it does not parse. */
    public static function subjectExpiry(string $jwt): ?float
    {
        $parts = explode('.', $jwt);
        if (count($parts) !== 3) {
            return null;
        }
        $json = base64_decode(strtr($parts[1], '-_', '+/'), true);
        $claims = $json === false ? null : json_decode($json, true);
        return is_array($claims) && isset($claims['exp']) && (is_int($claims['exp']) || is_float($claims['exp'])) ? (float) $claims['exp'] : null;
    }

    /**
     * @param array<string, string> $form
     * @return array{0: string, 1: float} the access token and its lifetime in seconds
     * @throws ServiceTokenException
     */
    private function request(#[\SensitiveParameter] array $form): array
    {
        $uri = $this->cfg->tokenUri;
        $resolve = $this->pin($uri);
        $headers = ['Content-Type: application/x-www-form-urlencoded', 'Accept: application/json', 'Expect:'];
        if ($this->cfg->authMethod === OAuthClientSettings::POST) {
            $form += ['client_id' => $this->cfg->clientId, 'client_secret' => $this->cfg->clientSecret()];
        } else {
            $headers[] = 'Authorization: Basic ' . base64_encode(urlencode($this->cfg->clientId) . ':' . urlencode($this->cfg->clientSecret()));
        }
        $body = '';
        $tooLarge = false;
        $https = str_starts_with(strtolower($uri), 'https:');
        $ch = curl_init($uri);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => http_build_query($form, '', '&', PHP_QUERY_RFC1738),
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_TIMEOUT_MS => $this->cfg->timeoutMs,
            CURLOPT_CONNECTTIMEOUT_MS => $this->cfg->timeoutMs,
            CURLOPT_NOSIGNAL => true,
            CURLOPT_PROTOCOLS => $https ? CURLPROTO_HTTPS : CURLPROTO_HTTP,
            CURLOPT_RESOLVE => [$resolve],
            CURLOPT_SSL_VERIFYPEER => true,
            CURLOPT_SSL_VERIFYHOST => 2,
            CURLOPT_WRITEFUNCTION => static function ($ch, string $chunk) use (&$body, &$tooLarge): int {
                if (strlen($body) + strlen($chunk) > self::MAX_RESPONSE_BYTES) {
                    $tooLarge = true;
                    return 0; // aborts the transfer
                }
                $body .= $chunk;
                return strlen($chunk);
            },
        ]);
        if ($this->cfg->caFile !== null) {
            curl_setopt($ch, CURLOPT_CAINFO, $this->cfg->caFile);
        }
        $ok = curl_exec($ch);
        $errno = curl_errno($ch);
        $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        if ($tooLarge) {
            throw new ServiceTokenException('too_large');
        }
        if ($ok === false || $errno !== 0) {
            throw new ServiceTokenException(match (true) {
                $errno === CURLE_OPERATION_TIMEDOUT => 'timeout',
                $errno === CURLE_COULDNT_RESOLVE_HOST => 'dns',
                in_array($errno, [35, 51, 53, 54, 58, 59, 60, 64, 66, 77, 80, 82, 83, 90, 91], true) => 'tls',
                default => 'network',
            });
        }
        if ($status >= 300 && $status < 400) {
            throw new ServiceTokenException('redirect');
        }
        $doc = json_decode($body, true, 32);
        if ($status !== 200) {
            $error = is_array($doc) && isset($doc['error']) && is_string($doc['error']) && preg_match('/^[A-Za-z0-9_.-]{1,64}$/D', $doc['error']) === 1 ? $doc['error'] : null;
            throw new ServiceTokenException("status_{$status}", $error);
        }
        if (!is_array($doc) || array_is_list($doc) && $doc !== []) {
            throw new ServiceTokenException('invalid_response');
        }
        $token = $doc['access_token'] ?? null;
        if (!is_string($token) || $token === '' || strlen($token) > 16384 || preg_match('/[\s\x00-\x1F\x7F]/', $token) === 1) {
            throw new ServiceTokenException('invalid_response');
        }
        if (!is_string($doc['token_type'] ?? null) || strtolower($doc['token_type']) !== 'bearer') {
            throw new ServiceTokenException('token_type');
        }
        if (!array_key_exists('expires_in', $doc)) {
            return [$token, (float) self::DEFAULT_LIFETIME];
        }
        if (!(is_int($doc['expires_in']) || is_float($doc['expires_in'])) || $doc['expires_in'] <= 0) {
            throw new ServiceTokenException('invalid_response');
        }
        return [$token, (float) $doc['expires_in']];
    }

    /** The access policy of the introspection and JWKS requests: the CURLOPT_RESOLVE entry pinning the connection to the checked address. */
    private function pin(string $uri): string
    {
        $u = parse_url($uri) ?: [];
        $host = strtolower((string) ($u['host'] ?? ''));
        $scheme = strtolower((string) ($u['scheme'] ?? ''));
        $port = (int) ($u['port'] ?? ($scheme === 'https' ? 443 : 80));
        $approved = $scheme === 'https' && in_array("{$host}:{$port}", $this->cfg->privateHosts, true);
        $bare = trim($host, '[]');
        $addresses = filter_var($bare, FILTER_VALIDATE_IP) ? [$bare] : array_merge(gethostbynamel($host) ?: [], array_column(@dns_get_record($host, DNS_AAAA) ?: [], 'ipv6'));
        if (!$addresses) {
            throw new ServiceTokenException('dns');
        }
        if (!$approved) {
            foreach ($addresses as $a) {
                if (JwksClient::blocked($a)) {
                    throw new ServiceTokenException('blocked_address');
                }
            }
        }
        return "{$host}:{$port}:" . (str_contains($addresses[0], ':') ? "[{$addresses[0]}]" : $addresses[0]);
    }
}
