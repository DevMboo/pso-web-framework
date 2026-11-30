<?php

declare(strict_types=1);

namespace Pso\Observability;

use Monolog\Formatter\JsonFormatter;
use Monolog\LogRecord;
use Monolog\Processor\ProcessorInterface;
use Pso\Http\Correlation;

/** The redaction rules of every PSO runtime: JWTs, bearer / basic credentials, credentials in URLs, password|secret|token|api_key pairs. */
final class Redaction
{
    public const REDACTED = '[REDACTED]';

    public static function apply(?string $text): string
    {
        if ($text === null || $text === '') {
            return (string) $text;
        }
        $o = preg_replace('/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/', self::REDACTED, $text) ?? $text;
        $o = preg_replace('/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/i', '$1 ' . self::REDACTED, $o) ?? $o;
        $o = preg_replace('/\b([a-z][a-z0-9+.-]*:\/\/)([^\s\/:@]+):([^\s\/@]+)@/i', '$1' . self::REDACTED . '@', $o) ?? $o;
        return preg_replace('/\b(password|passwd|secret|token|api[-_]?key)=([^\s&;,]+)/i', '$1=' . self::REDACTED, $o) ?? $o;
    }
}
