<?php

declare(strict_types=1);

namespace Pso\Security;

use Pso\Settings\IntrospectionSettings;

/**
 * One RFC 7662 introspection request: POST token=<JWT>&token_type_hint=access_token with HTTP Basic client authentication (RFC 6749 2.3.1:
 * the form-urlencoded client id and secret), under the JWKS access policy (blocked addresses unless approved, connection pinned to the checked
 * address), no redirects, PSO_JWT_INTROSPECTION_TIMEOUT_MS for the whole exchange and a 64 KiB response limit.
 */
final class IntrospectionClient
{
    public const MAX_RESPONSE_BYTES = 65536;

    public function __construct(private readonly IntrospectionSettings $cfg)
    {
    }

    /**
     * @return array<string, mixed> the response object (its "active" member is a boolean)
     * @throws \RuntimeException on any failure (the message never contains the token or the secret)
     */
    public function introspect(string $token): array
    {
        $resolve = JwksClient::pin($this->cfg->uri, $this->cfg->privateHosts, 'introspection', 'PSO_JWT_INTROSPECTION_PRIVATE_HOSTS');
        $body = '';
        $tooLarge = false;
        $https = str_starts_with(strtolower($this->cfg->uri), 'https:');
        $ch = curl_init($this->cfg->uri);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => http_build_query(['token' => $token, 'token_type_hint' => 'access_token'], '', '&', PHP_QUERY_RFC1738),
            CURLOPT_HTTPHEADER => [
                'Content-Type: application/x-www-form-urlencoded',
                'Accept: application/json',
                'Authorization: Basic ' . base64_encode(urlencode($this->cfg->clientId) . ':' . urlencode($this->cfg->clientSecret())),
                'Expect:',
            ],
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
            throw new \RuntimeException('the introspection response is larger than 64 KiB');
        }
        if ($ok === false || $errno !== 0) {
            throw new \RuntimeException($errno === CURLE_OPERATION_TIMEDOUT ? 'the introspection request timed out' : "the introspection request failed (curl error {$errno})");
        }
        if ($status !== 200) {
            throw new \RuntimeException("the introspection endpoint answered HTTP {$status}");
        }
        try {
            $doc = json_decode($body, true, 32, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new \RuntimeException('the introspection response is not JSON');
        }
        if (!is_array($doc) || !array_key_exists('active', $doc) || !is_bool($doc['active'])) {
            throw new \RuntimeException('the introspection response has no boolean "active" member');
        }
        return $doc;
    }
}
