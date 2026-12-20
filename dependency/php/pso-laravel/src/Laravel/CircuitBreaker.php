<?php

declare(strict_types=1);

namespace Pso\Laravel;

use Psr\Log\LoggerInterface;

/**
 * The circuit breaker of the upstream services (PSO_UPSTREAM_<NAME>_CIRCUIT_*): CLOSED -> OPEN -> HALF_OPEN -> CLOSED (or back to OPEN), the
 * semantics every PSO runtime shares. Every attempt is recorded: a connection failure, a timeout, a TLS failure or a 5xx answer is a failure,
 * any other answer a success. OPEN moves to HALF_OPEN lazily, on the first call after the open time (no timers).
 *
 * LIMITATION: the state lives in this PHP process only (a static in-memory store), it is not shared between processes or instances. Under
 * PHP-FPM every worker process has its own breaker, and it lasts as long as the worker (pm.max_requests), so a failing upstream is detected
 * per worker: each worker sends FAILURE_THRESHOLD failing attempts before it fails fast. It is most useful in long-running processes
 * (Octane, queue workers, pso:work).
 */
final class CircuitBreaker
{
    public const CLOSED = 'closed';
    public const OPEN = 'open';
    public const HALF_OPEN = 'half_open';

    /** @var array<string, array{state: string, failures: int, opens: int, openedAt: float, inFlight: int, probeSuccesses: int, retries: int}> */
    private static array $states = [];

    /** @return array{state: string, failures: int, opens: int, openedAt: float, inFlight: int, probeSuccesses: int, retries: int} */
    private static function &state(string $service): array
    {
        self::$states[$service] ??= ['state' => self::CLOSED, 'failures' => 0, 'opens' => 0, 'openedAt' => 0.0, 'inFlight' => 0, 'probeSuccesses' => 0, 'retries' => 0];
        return self::$states[$service];
    }

    /**
     * Asks to send one attempt: null when it may be sent (true for a half-open probe is returned in $probe), otherwise the seconds until
     * the circuit half-opens (rounded up, at least 1): the call must fail fast without any network I/O.
     *
     * @param array{failureThreshold: int, openMs: int, halfOpenProbes: int} $cfg
     */
    public static function acquire(string $service, array $cfg, ?bool &$probe, LoggerInterface $logger): ?int
    {
        $s = &self::state($service);
        $probe = false;
        $now = microtime(true);
        if ($s['state'] === self::OPEN) {
            $remaining = $s['openedAt'] + $cfg['openMs'] / 1000 - $now;
            if ($remaining > 0) {
                return max(1, (int) ceil($remaining));
            }
            $s['state'] = self::HALF_OPEN;
            $s['inFlight'] = 0;
            $s['probeSuccesses'] = 0;
            $logger->info('circuit half-open', ['upstream' => $service]);
        }
        if ($s['state'] === self::HALF_OPEN) {
            if ($s['inFlight'] >= $cfg['halfOpenProbes']) {
                return 1;
            }
            $s['inFlight']++;
            $probe = true;
        }
        return null;
    }

    /** @param array{failureThreshold: int, openMs: int, halfOpenProbes: int} $cfg */
    public static function success(string $service, array $cfg, bool $probe, LoggerInterface $logger): void
    {
        $s = &self::state($service);
        if ($probe) {
            $s['inFlight'] = max(0, $s['inFlight'] - 1);
        }
        if ($s['state'] === self::CLOSED) {
            $s['failures'] = 0;
        } elseif ($s['state'] === self::HALF_OPEN && $probe && ++$s['probeSuccesses'] >= $cfg['halfOpenProbes']) {
            $s['state'] = self::CLOSED;
            $s['failures'] = 0;
            $s['inFlight'] = 0;
            $s['probeSuccesses'] = 0;
            $logger->info('circuit closed', ['upstream' => $service]);
        }
    }

    /** @param array{failureThreshold: int, openMs: int, halfOpenProbes: int} $cfg */
    public static function failure(string $service, array $cfg, bool $probe, LoggerInterface $logger): void
    {
        $s = &self::state($service);
        if ($probe) {
            $s['inFlight'] = max(0, $s['inFlight'] - 1);
        }
        $s['failures']++;
        if (($s['state'] === self::CLOSED && $s['failures'] >= $cfg['failureThreshold']) || ($s['state'] === self::HALF_OPEN && $probe)) {
            $s['state'] = self::OPEN;
            $s['openedAt'] = microtime(true);
            $s['opens']++;
            $s['inFlight'] = 0;
            $s['probeSuccesses'] = 0;
            $logger->warning('circuit opened', ['upstream' => $service, 'consecutiveFailures' => $s['failures']]);
        }
    }

    /** An attempt that was granted but whose outcome is not recorded (nothing was sent: policy refusal, token unavailable). */
    public static function release(string $service, bool $probe): void
    {
        if ($probe) {
            $s = &self::state($service);
            $s['inFlight'] = max(0, $s['inFlight'] - 1);
        }
    }

    public static function retried(string $service): void
    {
        $s = &self::state($service);
        $s['retries']++;
    }

    /** @return array{state: string, consecutiveFailures: int, opens: int, retries: int} the state of this process for the service */
    public static function snapshot(string $service): array
    {
        $s = self::$states[$service] ?? null;
        return ['state' => $s['state'] ?? self::CLOSED, 'consecutiveFailures' => $s['failures'] ?? 0, 'opens' => $s['opens'] ?? 0, 'retries' => $s['retries'] ?? 0];
    }

    /** Forgets every state (tests). */
    public static function reset(): void
    {
        self::$states = [];
    }
}
