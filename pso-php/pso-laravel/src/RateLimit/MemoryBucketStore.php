<?php

declare(strict_types=1);

namespace Pso\RateLimit;

/** One process only (tests, a long-running worker). */
final class MemoryBucketStore implements BucketStore
{
    /** @var array<string, array{0: float, 1: float}> */
    private array $b = [];

    public function update(string $key, callable $update): array
    {
        $v = $update($this->b[$key] ?? null);
        unset($this->b[$key]);
        $this->b[$key] = $v; // least recently used last
        if (count($this->b) > 10_000) {
            array_shift($this->b);
        }
        return $v;
    }
}
