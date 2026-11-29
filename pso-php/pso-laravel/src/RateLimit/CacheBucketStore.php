<?php

declare(strict_types=1);

namespace Pso\RateLimit;

/** A Laravel cache store (redis, database, file) shared by every PHP worker, with an atomic lock per key. */
final class CacheBucketStore implements BucketStore
{
    public function __construct(private readonly \Illuminate\Cache\Repository $cache, private readonly int $ttlSeconds = 3600)
    {
        if (!$cache->getStore() instanceof \Illuminate\Contracts\Cache\LockProvider) {
            throw new \Pso\Settings\ConfigurationException(['the rate-limit cache store does not support atomic locks: use redis, database, file or array (PSO_RATE_LIMIT_STORE)']);
        }
    }

    public function update(string $key, callable $update): array
    {
        $k = 'pso:rl:' . hash('sha256', $key);
        /** @var \Illuminate\Contracts\Cache\LockProvider $store */
        $store = $this->cache->getStore();
        return $store->lock($k . ':lock', 2)->block(1, function () use ($k, $update) {
            $v = $update($this->cache->get($k));
            $this->cache->put($k, $v, $this->ttlSeconds);
            return $v;
        });
    }
}
