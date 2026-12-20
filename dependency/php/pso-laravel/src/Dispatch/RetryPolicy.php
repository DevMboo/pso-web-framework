<?php

declare(strict_types=1);

namespace Pso\Dispatch;

/**
 * The retry policy of a consumer group: inline back-off (default) or broker-side delayed redelivery (retryMode "delayed"). The schedule, the
 * tiers, the attempt header and the topology names are identical in every runtime (support/fixtures/contracts/dispatch/delayed-retry.json):
 * a consumer group may move between runtimes.
 */
final class RetryPolicy
{
    public const MIN_DELAY_MS = 100;
    public const MAX_DELAY_MS = 7 * 24 * 3_600_000;
    public const MAX_TIERS = 10;
    public const ATTEMPT_HEADER = 'x-pso-attempt';
    public const DUE_HEADER = 'x-pso-retry-due';

    /** @param list<int> $delays explicit delays in ms (after attempt 1, 2, ...; the last one repeats) */
    public function __construct(
        public readonly string $mode = 'inline',
        public readonly bool $enabled = true,
        public readonly int $maxAttempts = 3,
        public readonly int $initialDelayMs = 1000,
        public readonly int $maxDelayMs = 30_000,
        public readonly float $multiplier = 2.0,
        public readonly array $delays = [],
    ) {
    }

    /** "<int>(ms|s|m|h)" or an int (milliseconds) -> milliseconds. */
    public static function parseDuration(string|int $v): int
    {
        if (is_int($v)) {
            return $v;
        }
        if (preg_match('/^(\d+)(ms|s|m|h)$/D', trim($v), $m) !== 1) {
            throw new \InvalidArgumentException("\"{$v}\" is not a duration (<int>ms|s|m|h)");
        }
        return (int) $m[1] * ['ms' => 1, 's' => 1000, 'm' => 60_000, 'h' => 3_600_000][$m[2]];
    }

    /**
     * Builds and validates a policy; a bad one throws DispatchException PSO_DISPATCH_RETRY.
     * @param list<string|int> $delays
     */
    public static function create(string $mode = 'inline', bool $enabled = true, int $maxAttempts = 3, int $initialDelayMs = 1000, int $maxDelayMs = 30_000, float $multiplier = 2.0, array $delays = []): self
    {
        $problems = [];
        $parsed = [];
        foreach ($delays as $d) {
            try {
                $parsed[] = self::parseDuration($d);
            } catch (\InvalidArgumentException $e) {
                $problems[] = $e->getMessage();
            }
        }
        if (!in_array($mode, ['inline', 'delayed'], true)) {
            $problems[] = "retry mode \"{$mode}\" must be inline or delayed";
        }
        foreach ($parsed as $ms) {
            if ($ms < self::MIN_DELAY_MS || $ms > self::MAX_DELAY_MS) {
                $problems[] = "retry delay {$ms}ms must be between 100ms and 7 days";
            }
        }
        $p = new self(in_array($mode, ['inline', 'delayed'], true) ? $mode : 'inline', $enabled, $maxAttempts, $initialDelayMs, $maxDelayMs, $multiplier, $parsed);
        if (!$problems && $mode === 'delayed') {
            $tiers = $p->tiers();
            if (count($tiers) > self::MAX_TIERS) {
                $problems[] = 'the retry schedule has ' . count($tiers) . ' distinct delays (at most ' . self::MAX_TIERS . ')';
            }
            foreach ($tiers as $ms) {
                if ($ms < self::MIN_DELAY_MS || $ms > self::MAX_DELAY_MS) {
                    $problems[] = "retry delay {$ms}ms must be between 100ms and 7 days";
                    break;
                }
            }
        }
        if ($problems) {
            throw new DispatchException('PSO_DISPATCH_RETRY', implode('; ', $problems));
        }
        return $p;
    }

    /** The policy of the dispatch settings block: retryMode / retryDelays beside maxAttempts and the back-off settings. */
    public static function fromSettings(array $s): self
    {
        $max = (int) ($s['maxAttempts'] ?? 3);
        return self::create(strtolower((string) ($s['retryMode'] ?? 'inline')), $max > 0, max(1, $max), (int) ($s['initialDelayMs'] ?? 1000), (int) ($s['maxDelayMs'] ?? 30_000),
            (float) ($s['multiplier'] ?? 2.0), array_values($s['retryDelays'] ?? []));
    }

    public function delayed(): bool
    {
        return $this->mode === 'delayed';
    }

    /** The delay (ms) after the failure of attempt $n (n >= 1). */
    public function delayFor(int $n): int
    {
        if ($this->delays) {
            return $this->delays[min($n - 1, count($this->delays) - 1)];
        }
        return (int) min($this->maxDelayMs, round($this->initialDelayMs * $this->multiplier ** ($n - 1)));
    }

    /** @return list<int> the distinct delays of delayFor(1..maxAttempts-1), ascending */
    public function tiers(): array
    {
        if (!$this->enabled || $this->maxAttempts <= 1) {
            return [];
        }
        $t = [];
        for ($n = 1; $n < $this->maxAttempts; $n++) {
            $t[$this->delayFor($n)] = true;
        }
        $t = array_keys($t);
        sort($t);
        return $t;
    }

    /** The attempt a delivery runs: x-pso-attempt (>= 2) when it was scheduled for this group, else 1; never above $maxAttempts. */
    public static function attemptOf(array $headers, string $group, int $maxAttempts): int
    {
        $n = 1;
        $raw = $headers[self::ATTEMPT_HEADER] ?? null;
        if (is_string($raw) && preg_match('/^\d+$/D', $raw) === 1 && (int) $raw >= 2 && ($headers['x-pso-group'] ?? null) === $group) {
            $n = (int) $raw;
        }
        return max(1, min($n, $maxAttempts));
    }

    /**
     * The headers of a scheduled redelivery: the original ones (RabbitMQ's x-death bookkeeping dropped) plus the retry headers.
     * @param array<string, string> $original
     * @return array<string, string>
     */
    public static function retryHeaders(array $original, string $channel, string $group, int $nextAttempt, int $nowMs, int $delayMs): array
    {
        $h = [];
        foreach ($original as $k => $v) {
            $k = (string) $k;
            if ($k === 'x-death' || str_starts_with($k, 'x-first-death-') || str_starts_with($k, 'x-last-death-')
                || in_array($k, [self::ATTEMPT_HEADER, self::DUE_HEADER, 'x-pso-group', 'x-pso-original-channel'], true)) {
                continue;
            }
            $h[$k] = $v;
        }
        $h[self::ATTEMPT_HEADER] = (string) $nextAttempt;
        $h[self::DUE_HEADER] = (string) ($nowMs + $delayMs);
        $h['x-pso-group'] = $group;
        $h['x-pso-original-channel'] = $channel;
        return $h;
    }

    // ---------------------------------------------------------------- topology names (identical in every runtime)
    public static function redisDelayedKey(string $channel, string $group): string
    {
        return "{$channel}:retry:{$group}:delayed";
    }

    public static function redisRetryStream(string $channel, string $group): string
    {
        return "{$channel}:retry:{$group}";
    }

    public static function rabbitmqRetryQueue(string $prefix, string $channel, string $group, int $delayMs): string
    {
        return "{$prefix}{$channel}.{$group}.retry.{$delayMs}";
    }

    public static function kafkaRetryTopic(string $channel, string $group, int $delayMs): string
    {
        return "{$channel}.{$group}.retry-{$delayMs}ms";
    }

    public static function kafkaRetryGroup(string $group): string
    {
        return "{$group}.retry";
    }
}
