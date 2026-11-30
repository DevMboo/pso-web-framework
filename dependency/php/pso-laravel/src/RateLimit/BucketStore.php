<?php

declare(strict_types=1);

namespace Pso\RateLimit;

/** Where the buckets live. PHP serves each request in its own process state, so production buckets live in a shared cache store. */
interface BucketStore
{
    /**
     * Runs $update on the bucket of $key atomically and stores its result.
     *
     * @param callable(array{0: float, 1: float}|null): array{0: float, 1: float} $update
     */
    public function update(string $key, callable $update): array;
}
