<?php

declare(strict_types=1);

namespace Pso\Security;

use Pso\Settings\JwtSettings;

/**
 * Fetches the JWKS document under the PSO access policy: an endpoint that is, or resolves to, a private, link-local (incl. the cloud metadata
 * address), shared, reserved, multicast or unspecified address is refused unless approved by its exact host:port (https only); loopback
 * stays allowed; redirects are never followed; the connection goes to the address that was checked (CURLOPT_RESOLVE pinning).
 */
final class JwksClient
{
    public function __construct(private readonly JwtSettings $cfg)
    {
    }

    public static function blocked(string $ip): bool
    {
        if (preg_match('/^::ffff:(\d+\.\d+\.\d+\.\d+)$/iD', $ip, $m) === 1) {
            $ip = $m[1];
        }
        if ($ip === '::1' || str_starts_with($ip, '127.')) {
            return false;
        }
        if (filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4)) {
            [$a, $b] = array_map('intval', explode('.', $ip));
            return $a === 0 || $a === 10 || ($a === 100 && $b >= 64 && $b <= 127) || ($a === 169 && $b === 254) || ($a === 172 && $b >= 16 && $b <= 31)
                || ($a === 192 && $b === 0) || ($a === 192 && $b === 168) || ($a === 198 && ($b === 18 || $b === 19)) || $a >= 224;
        }
        $bin = @inet_pton($ip);
        if ($bin === false) {
            return true;
        }
        $first = (ord($bin[0]) << 8) | ord($bin[1]);
        return $ip === '::' || ($first & 0xfe00) === 0xfc00 || ($first & 0xffc0) === 0xfe80 || ($first & 0xff00) === 0xff00 || ($first === 0x2001 && ord($bin[2]) === 0x0d && ord($bin[3]) === 0xb8);
    }

    /**
     * The access policy for an outbound identity-provider request (JWKS, token introspection): resolves the URI's host, refuses a blocked
     * address unless host:port is approved (https only) and returns the CURLOPT_RESOLVE entry that pins the connection to the checked address.
     *
     * @param list<string> $privateHosts
     * @throws \RuntimeException
     */
    public static function pin(string $uri, array $privateHosts, string $what, string $approvalVariable): string
    {
        $u = parse_url($uri);
        $host = strtolower((string) ($u['host'] ?? ''));
        $port = (int) ($u['port'] ?? (($u['scheme'] ?? '') === 'https' ? 443 : 80));
        $approved = ($u['scheme'] ?? '') === 'https' && in_array("{$host}:{$port}", $privateHosts, true);
        $addresses = filter_var(trim($host, '[]'), FILTER_VALIDATE_IP) ? [trim($host, '[]')] : array_merge(gethostbynamel($host) ?: [], array_column(@dns_get_record($host, DNS_AAAA) ?: [], 'ipv6'));
        if (!$addresses) {
            throw new \RuntimeException("the {$what} host does not resolve");
        }
        if (!$approved) {
            foreach ($addresses as $a) {
                if (self::blocked($a)) {
                    throw new \RuntimeException("the {$what} request was refused: the {$what} host resolves to a private or otherwise blocked address (approve it with {$approvalVariable} = host:port)");
                }
            }
        }
        return "{$host}:{$port}:" . (str_contains($addresses[0], ':') ? "[{$addresses[0]}]" : $addresses[0]);
    }

    /** @return array<string, mixed> */
    public function fetch(): array
    {
        $resolve = self::pin($this->cfg->jwksUri, $this->cfg->privateHosts, 'JWKS', 'PSO_JWT_JWKS_PRIVATE_HOSTS');
        $ch = curl_init($this->cfg->jwksUri);
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true, CURLOPT_FOLLOWLOCATION => false, CURLOPT_CONNECTTIMEOUT => 5, CURLOPT_TIMEOUT => 5, CURLOPT_PROTOCOLS => CURLPROTO_HTTPS | CURLPROTO_HTTP,
            CURLOPT_RESOLVE => [$resolve], CURLOPT_HTTPHEADER => ['Accept: application/json'],
            CURLOPT_SSL_VERIFYPEER => true, CURLOPT_SSL_VERIFYHOST => 2, CURLOPT_MAXFILESIZE => 512 * 1024,
        ]);
        if ($this->cfg->caFile !== null) {
            curl_setopt($ch, CURLOPT_CAINFO, $this->cfg->caFile);
        }
        $body = curl_exec($ch);
        $status = curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        if (!is_string($body) || $status !== 200) {
            throw new \RuntimeException("JWKS answered HTTP {$status}");
        }
        $doc = json_decode($body, true);
        if (!is_array($doc)) {
            throw new \RuntimeException('JWKS document is not JSON');
        }
        return $doc;
    }
}
