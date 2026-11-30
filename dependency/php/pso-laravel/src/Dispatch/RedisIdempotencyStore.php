<?php

declare(strict_types=1);

namespace Pso\Dispatch;

use Predis\Client;

/** Durable, shared, atomic claims (one Lua step each); keys pso:idem:<group>:<event id> and the scripts of every runtime. */
final class RedisIdempotencyStore implements IdempotencyStore
{
    private const CLAIM = "local v = redis.call('GET', KEYS[1])\nif v == '1' then return 'done' end\nif v and v ~= ARGV[1] then return 'busy' end\nredis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])\nreturn 'claimed'";
    private const RENEW = "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('PEXPIRE', KEYS[1], ARGV[2]) return 1 end return 0";
    private const COMPLETE = "local v = redis.call('GET', KEYS[1])\nif v and v ~= '1' and v ~= ARGV[1] then return 0 end\nredis.call('SET', KEYS[1], '1', 'PX', ARGV[2])\nreturn 1";
    private const RELEASE = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";
    private ?Client $client = null;

    public function __construct(private readonly string $url, private readonly string $prefix = 'pso:idem:')
    {
    }

    private function run(string $script, string $key, string $a, ?int $b = null): mixed
    {
        $this->client ??= RedisStreamsAdapter::connect($this->url);
        $args = $b === null ? [$a] : [$a, (string) max(1, $b)];
        return $this->client->eval($script, 1, $this->prefix . $key, ...$args);
    }

    public function claim(string $key, string $owner, int $leaseMs): string
    {
        return (string) $this->run(self::CLAIM, $key, "p:{$owner}", $leaseMs);
    }

    public function renew(string $key, string $owner, int $leaseMs): bool
    {
        return (int) $this->run(self::RENEW, $key, "p:{$owner}", $leaseMs) === 1;
    }

    public function complete(string $key, string $owner, int $ttlMs): bool
    {
        return (int) $this->run(self::COMPLETE, $key, "p:{$owner}", $ttlMs) === 1;
    }

    public function release(string $key, string $owner): void
    {
        $this->run(self::RELEASE, $key, "p:{$owner}");
    }
}
