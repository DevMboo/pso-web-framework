<?php

declare(strict_types=1);

namespace Pso\Dispatch;

use Pso\Settings\ConfigurationException;

/**
 * Samples consumer lag and dead-letter depth (BacklogProbe) for the (channel, group) pairs this service consumes, the same semantics as the
 * other PSO runtimes. PHP has no background thread: the pso:work loop calls tick() between polls (never on the message path), the first
 * sample is taken at start, then one every interval. A sample has a deadline (the timeout): a question asked once it has passed is not
 * sent and reads null "timeout", so an unreachable broker stalls the worker loop for about one timeout per interval, never more than two.
 * A value that could not be read is null with a short reason (error code or exception type, never the message), never a zero.
 *
 * Configuration: PSO_DISPATCH_BACKLOG_INTERVAL (default "15s", "0s" = off, else 1s..1h) and PSO_DISPATCH_BACKLOG_TIMEOUT (default
 * min(2s, interval), 100ms..30s and not longer than the interval); durations "<int>ms|s|m|h".
 *
 * @phpstan-type Snapshot array{provider: string, sampledAt: string, durationMs: int, intervalMs: int,
 *     consumers: list<array{channel: string, group: string, lag: ?int, pending: ?int, error?: string}>,
 *     deadLetters: list<array{channel: string, deadLetterChannel: string, depth: ?int, error?: string}>}
 */
final class BacklogSampler
{
    public const DEFAULT_INTERVAL_MS = 15_000;
    public const DEFAULT_TIMEOUT_MS = 2_000;

    /** @var list<array{channel: string, group: string}> */
    private array $targets = [];
    /** @var list<string> */
    private array $deadLetters;
    private ?array $last = null;
    private ?float $next = null;
    /** @var callable(): float */
    private $clock;

    /**
     * @param list<array{channel: string, group: string}> $targets
     * @param array{intervalMs: int, timeoutMs: int} $settings
     */
    public function __construct(private readonly BacklogProbe $probe, private readonly string $provider, array $targets, private readonly array $settings, bool $deadLetter = true, ?callable $clock = null)
    {
        $seen = [];
        foreach ($targets as $t) {
            $k = "{$t['channel']}\0{$t['group']}";
            if (!isset($seen[$k])) {
                $seen[$k] = true;
                $this->targets[] = ['channel' => $t['channel'], 'group' => $t['group']];
            }
        }
        $this->deadLetters = $deadLetter ? array_values(array_unique(array_column($this->targets, 'channel'))) : [];
        $this->clock = $clock ?? fn (): float => microtime(true);
    }

    /** The (channel, group) pairs the dispatcher's registered consumers read. @return list<array{channel: string, group: string}> */
    public static function targets(Dispatcher $d): array
    {
        $out = [];
        foreach ($d->consumers() as $c) {
            $decl = $d->registry->get($c['type']);
            if ($decl !== null) {
                $out[] = ['channel' => $decl->channel, 'group' => $c['group']];
            }
        }
        return $out;
    }

    /**
     * PSO_DISPATCH_BACKLOG_INTERVAL / PSO_DISPATCH_BACKLOG_TIMEOUT, validated like the other runtimes; a bad value is a configuration error.
     * @param array<string, string> $env
     * @return array{intervalMs: int, timeoutMs: int}
     */
    public static function settings(array $env): array
    {
        $problems = [];
        $dur = function (string $var, int $default) use ($env, &$problems): int {
            $raw = trim((string) ($env[$var] ?? ''));
            if ($raw === '') {
                return $default;
            }
            if (preg_match('/^(\d+)(ms|s|m|h)$/D', $raw, $m) !== 1) {
                $problems[] = "{$var} must be a duration like \"15s\" or \"500ms\"";
                return $default;
            }
            return (int) $m[1] * ['ms' => 1, 's' => 1000, 'm' => 60_000, 'h' => 3_600_000][$m[2]];
        };
        $interval = $dur('PSO_DISPATCH_BACKLOG_INTERVAL', self::DEFAULT_INTERVAL_MS);
        $timeout = $dur('PSO_DISPATCH_BACKLOG_TIMEOUT', $interval > 0 ? min(self::DEFAULT_TIMEOUT_MS, $interval) : self::DEFAULT_TIMEOUT_MS);
        if ($interval !== 0 && ($interval < 1000 || $interval > 3_600_000)) {
            $problems[] = 'PSO_DISPATCH_BACKLOG_INTERVAL must be 0s (off) or between 1s and 1h';
        } elseif ($interval !== 0 && ($timeout < 100 || $timeout > min(30_000, $interval))) {
            $problems[] = 'PSO_DISPATCH_BACKLOG_TIMEOUT must be between 100ms and 30s and not longer than PSO_DISPATCH_BACKLOG_INTERVAL';
        }
        if ($problems !== []) {
            throw new ConfigurationException($problems);
        }
        return ['intervalMs' => $interval, 'timeoutMs' => $timeout];
    }

    /** Samples when one is due (the first call samples at once); returns the new snapshot, or null when nothing was due. */
    public function tick(): ?array
    {
        if ($this->settings['intervalMs'] <= 0) {
            return null;
        }
        $now = ($this->clock)();
        if ($this->next !== null && $now < $this->next) {
            return null;
        }
        $snap = $this->sampleNow();
        // the next sample is one interval after this one ENDED: a slow broker never makes samples pile up
        $this->next = ($this->clock)() + $this->settings['intervalMs'] / 1000;
        return $snap;
    }

    /** The last complete sample; null before the first one. */
    public function snapshot(): ?array
    {
        return $this->last;
    }

    /** One sample now. @return Snapshot */
    public function sampleNow(): array
    {
        $t0 = ($this->clock)();
        $timeout = $this->settings['timeoutMs'] / 1000;
        $deadline = $t0 + $timeout;
        $consumers = [];
        foreach ($this->targets as ['channel' => $channel, 'group' => $group]) {
            [$r, $error] = $this->ask($deadline, $timeout, fn (float $t) => $this->probe->consumerBacklog($channel, $group, $t));
            $consumers[] = ['channel' => $channel, 'group' => $group, 'lag' => self::int($r['lag'] ?? null), 'pending' => self::int($r['pending'] ?? null)] + ($error !== null ? ['error' => $error] : []);
        }
        $deadLetters = [];
        foreach ($this->deadLetters as $channel) {
            [$r, $error] = $this->ask($deadline, $timeout, fn (float $t) => $this->probe->deadLetterDepth("{$channel}.dlq", $t));
            $deadLetters[] = ['channel' => $channel, 'deadLetterChannel' => "{$channel}.dlq", 'depth' => self::int($r)] + ($error !== null ? ['error' => $error] : []);
        }
        $end = ($this->clock)();
        return $this->last = ['provider' => $this->provider, 'sampledAt' => gmdate('Y-m-d\TH:i:s', (int) $end) . sprintf('.%03dZ', (int) (fmod($end, 1.0) * 1000)),
            'durationMs' => (int) round(($end - $t0) * 1000), 'intervalMs' => $this->settings['intervalMs'], 'consumers' => $consumers, 'deadLetters' => $deadLetters];
    }

    /** @return array{0: mixed, 1: ?string} the answer, or null and the reason */
    private function ask(float $deadline, float $timeout, callable $question): array
    {
        $left = $deadline - ($this->clock)();
        if ($left <= 0) {
            return [null, 'timeout'];
        }
        $started = ($this->clock)();
        try {
            return [$question(min($timeout, max(0.1, $left))), null];
        } catch (\Throwable $e) {
            if (($this->clock)() - $started >= min($timeout, $left) * 0.95) {
                return [null, 'timeout'];
            }
            return [null, $e instanceof DispatchException ? $e->codeName : (new \ReflectionClass($e))->getShortName()];
        }
    }

    private static function int(mixed $v): ?int
    {
        return is_int($v) || (is_numeric($v) && (string) (int) $v === (string) $v) ? (int) $v : null;
    }

    /**
     * The Prometheus text of a snapshot: gauges pso_dispatch_consumer_lag{channel,group}, pso_dispatch_consumer_pending{channel,group} and
     * pso_dispatch_dead_letter_depth{channel="<channel>.dlq"}. A null value is no series line (never a zero).
     */
    public static function prometheus(array $snapshot): string
    {
        $esc = fn (string $v): string => str_replace(['\\', '"', "\n"], ['\\\\', '\\"', '\\n'], $v);
        $lag = $pending = $dlq = '';
        foreach ($snapshot['consumers'] ?? [] as $c) {
            $l = "{channel=\"{$esc($c['channel'])}\",group=\"{$esc($c['group'])}\"}";
            if ($c['lag'] !== null) {
                $lag .= "pso_dispatch_consumer_lag{$l} {$c['lag']}\n";
            }
            if ($c['pending'] !== null) {
                $pending .= "pso_dispatch_consumer_pending{$l} {$c['pending']}\n";
            }
        }
        foreach ($snapshot['deadLetters'] ?? [] as $d) {
            if ($d['depth'] !== null) {
                $dlq .= "pso_dispatch_dead_letter_depth{channel=\"{$esc($d['deadLetterChannel'])}\"} {$d['depth']}\n";
            }
        }
        return ($lag !== '' ? "# TYPE pso_dispatch_consumer_lag gauge\n{$lag}" : '') . ($pending !== '' ? "# TYPE pso_dispatch_consumer_pending gauge\n{$pending}" : '')
            . ($dlq !== '' ? "# TYPE pso_dispatch_dead_letter_depth gauge\n{$dlq}" : '');
    }
}
