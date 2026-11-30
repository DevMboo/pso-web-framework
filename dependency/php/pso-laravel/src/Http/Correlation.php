<?php

declare(strict_types=1);

namespace Pso\Http;

use Pso\Dispatch\Envelope;

/**
 * Correlation id and W3C trace context of the current request (or Dispatch message): an incoming X-Correlation-ID of 8-64 characters from
 * [A-Za-z0-9._-] is kept, anything else is replaced by a new UUID; traceparent is continued with a new span id, or started.
 */
final class Correlation
{
    private static ?string $id = null;
    private static ?string $traceparent = null;

    public static function accept(?string $incoming): string
    {
        return $incoming !== null && preg_match('/^[A-Za-z0-9._-]{8,64}$/D', $incoming) === 1 ? $incoming : Envelope::uuid();
    }

    public static function continueTrace(?string $incoming): string
    {
        if ($incoming !== null && preg_match('/^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/D', $incoming, $m) === 1
            && $m[2] !== str_repeat('0', 32) && $m[3] !== str_repeat('0', 16) && $m[1] !== 'ff') {
            return "00-{$m[2]}-" . bin2hex(random_bytes(8)) . "-{$m[4]}";
        }
        return '00-' . bin2hex(random_bytes(16)) . '-' . bin2hex(random_bytes(8)) . '-01';
    }

    /** Replaces the current traceparent (the span that is current now) and returns the previous one, to restore it. */
    public static function swapTraceparent(?string $traceparent): ?string
    {
        $prev = self::$traceparent;
        self::$traceparent = $traceparent;
        return $prev;
    }

    public static function begin(string $id, ?string $traceparent): void
    {
        self::$id = $id;
        self::$traceparent = $traceparent;
    }

    public static function end(): void
    {
        self::$id = null;
        self::$traceparent = null;
    }

    public static function current(): ?string
    {
        return self::$id;
    }

    public static function traceparent(): ?string
    {
        return self::$traceparent;
    }

    public static function traceId(): ?string
    {
        return self::$traceparent !== null ? explode('-', self::$traceparent)[1] ?? null : null;
    }
}
