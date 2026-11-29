<?php

declare(strict_types=1);

namespace Pso\Dispatch;

/** One process only, forgotten on restart: tests and development (refused in production by the settings). */
final class MemoryIdempotencyStore implements IdempotencyStore
{
    /** @var array<string, array{0: string, 1: float}> */
    private array $v = [];

    private function get(string $key): ?string
    {
        $e = $this->v[$key] ?? null;
        if ($e === null || $e[1] <= microtime(true)) {
            unset($this->v[$key]);
            return null;
        }
        return $e[0];
    }

    public function claim(string $key, string $owner, int $leaseMs): string
    {
        $v = $this->get($key);
        if ($v === '1') {
            return 'done';
        }
        if ($v !== null && $v !== "p:{$owner}") {
            return 'busy';
        }
        $this->v[$key] = ["p:{$owner}", microtime(true) + $leaseMs / 1000];
        return 'claimed';
    }

    public function renew(string $key, string $owner, int $leaseMs): bool
    {
        if ($this->get($key) !== "p:{$owner}") {
            return false;
        }
        $this->v[$key] = ["p:{$owner}", microtime(true) + $leaseMs / 1000];
        return true;
    }

    public function complete(string $key, string $owner, int $ttlMs): bool
    {
        $v = $this->get($key);
        if ($v !== null && $v !== '1' && $v !== "p:{$owner}") {
            return false;
        }
        $this->v[$key] = ['1', microtime(true) + $ttlMs / 1000];
        return true;
    }

    public function release(string $key, string $owner): void
    {
        if ($this->get($key) === "p:{$owner}") {
            unset($this->v[$key]);
        }
    }
}
