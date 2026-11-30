<?php

declare(strict_types=1);

namespace Pso\Dispatch;

/** Atomic claims on <group>:<event id>: a lease while the handler runs, then a completion record ('claimed' | 'busy' | 'done'). */
interface IdempotencyStore
{
    public function claim(string $key, string $owner, int $leaseMs): string;

    public function renew(string $key, string $owner, int $leaseMs): bool;

    public function complete(string $key, string $owner, int $ttlMs): bool;

    public function release(string $key, string $owner): void;
}
