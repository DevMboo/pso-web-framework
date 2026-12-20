<?php

declare(strict_types=1);

namespace Pso\Security;

/**
 * The bounded introspection cache: key = SHA-256 hex of the token (never the token), value = active/inactive until an absolute expiry that
 * the caller bounds by the token's exp. An entry is never served after its expiry. When full: expired entries go first, then the oldest.
 * In-process: shared by the requests one PHP process serves (a long-running worker); under PHP-FPM each process starts empty.
 */
final class IntrospectionCache
{
    /** @var array<string, array{0: bool, 1: float}> insertion order = age */
    private array $entries = [];
    /** @var callable(): float */
    private $clock;

    /** @param (callable(): float)|null $clock */
    public function __construct(private readonly int $maxEntries = 10000, ?callable $clock = null)
    {
        $this->clock = $clock ?? static fn (): float => microtime(true);
    }

    public static function key(string $token): string
    {
        return hash('sha256', $token);
    }

    public function get(string $key): ?bool
    {
        $e = $this->entries[$key] ?? null;
        if ($e === null) {
            return null;
        }
        if (($this->clock)() >= $e[1]) {
            unset($this->entries[$key]);
            return null;
        }
        return $e[0];
    }

    public function put(string $key, bool $active, float $expiresAt): void
    {
        if ($expiresAt <= ($this->clock)()) {
            return;
        }
        unset($this->entries[$key]);
        if (count($this->entries) >= $this->maxEntries) {
            $now = ($this->clock)();
            $this->entries = array_filter($this->entries, static fn (array $e): bool => $e[1] > $now);
            while (count($this->entries) >= $this->maxEntries) {
                unset($this->entries[array_key_first($this->entries)]);
            }
        }
        $this->entries[$key] = [$active, $expiresAt];
    }

    /** @return array{0: bool, 1: float}|null the entry with its absolute expiry (tests and diagnostics) */
    public function entry(string $key): ?array
    {
        return $this->entries[$key] ?? null;
    }

    public function count(): int
    {
        return count($this->entries);
    }
}
