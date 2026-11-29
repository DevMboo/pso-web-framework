<?php

declare(strict_types=1);

namespace Pso\RateLimit;

/** Token buckets with the PSO rate-limit rules shared by every runtime (continuous refill, Retry-After). */
final class TokenBuckets
{
    /** @var callable(): float */
    private $clock;

    public function __construct(private readonly BucketStore $store, ?callable $clock = null)
    {
        $this->clock = $clock ?? fn (): float => microtime(true) * 1000.0;
    }

    /** @return array{allowed: bool, limit: int, remaining: int, retryAfter: int} */
    public function check(string $key, int $limit, int $windowSeconds, int $burst): array
    {
        $refill = $limit / ($windowSeconds * 1000.0);
        $now = ($this->clock)();
        $decision = null;
        $this->store->update($key, function (?array $b) use ($now, $refill, $burst, $limit, &$decision) {
            $tokens = $b === null ? (float) $burst : min((float) $burst, $b[0] + ($now - $b[1]) * $refill);
            if ($tokens >= 1) {
                $tokens -= 1;
                $decision = ['allowed' => true, 'limit' => $limit, 'remaining' => (int) floor($tokens), 'retryAfter' => 0];
            } else {
                $decision = ['allowed' => false, 'limit' => $limit, 'remaining' => 0, 'retryAfter' => (int) ceil((1 - $tokens) / $refill / 1000.0)];
            }
            return [$tokens, $now];
        });
        return $decision;
    }

    /**
     * The peer, or (behind a trusted proxy) the rightmost X-Forwarded-For address that is not itself a trusted proxy.
     *
     * @param list<string> $forwardedFor
     * @param list<string> $trustedProxies
     */
    public static function clientAddress(string $peer, array $forwardedFor, array $trustedProxies): string
    {
        $norm = static function (string $s): ?string {
            $s = trim(trim($s), '[]');
            if (filter_var($s, FILTER_VALIDATE_IP) === false) {
                return null;
            }
            if (preg_match('/^::ffff:(\d+\.\d+\.\d+\.\d+)$/iD', $s, $m) === 1) {
                return $m[1];
            }
            return inet_ntop((string) inet_pton($s)) ?: $s;
        };
        $trusted = static function (string $ip) use ($trustedProxies): bool {
            foreach ($trustedProxies as $t) {
                [$net, $bits] = array_pad(explode('/', trim($t), 2), 2, null);
                $a = @inet_pton($ip);
                $b = @inet_pton((string) $net);
                if ($a === false || $b === false || strlen($a) !== strlen($b)) {
                    continue;
                }
                $bits = $bits === null ? strlen($a) * 8 : (int) $bits;
                $bytes = intdiv($bits, 8);
                $rest = $bits % 8;
                if (substr($a, 0, $bytes) !== substr($b, 0, $bytes)) {
                    continue;
                }
                if ($rest === 0 || ((ord($a[$bytes]) ^ ord($b[$bytes])) & (0xff << (8 - $rest)) & 0xff) === 0) {
                    return true;
                }
            }
            return false;
        };
        $p = $norm($peer);
        $peerS = $p ?? $peer;
        if (!$trustedProxies || $p === null || !$trusted($p)) {
            return $peerS;
        }
        $chain = [];
        foreach ($forwardedFor as $line) {
            foreach (explode(',', $line) as $x) {
                $chain[] = $x;
            }
        }
        foreach (array_reverse($chain) as $raw) {
            $ip = $norm($raw);
            if ($ip === null) {
                return $peerS;
            }
            if (!$trusted($ip)) {
                return $ip;
            }
        }
        return $peerS;
    }
}
