<?php

declare(strict_types=1);

namespace Pso\Observability;

use Monolog\Handler\AbstractProcessingHandler;
use Monolog\Level;
use Monolog\LogRecord;
use OpenTelemetry\API\Logs\LogRecord as OtelLogRecord;
use OpenTelemetry\API\Logs\Severity;
use OpenTelemetry\API\Trace\Span;
use OpenTelemetry\API\Trace\SpanContext;
use OpenTelemetry\API\Trace\TraceFlags;
use OpenTelemetry\Context\Context;
use Pso\Http\Correlation;

/**
 * Monolog handler of the "pso" channel when PSO_OTEL_LOGS=true: each printed line becomes one OpenTelemetry log record. The channel's
 * PsoLogProcessor has already redacted the message and the string fields; Redaction::apply runs again here on the body and on every string
 * attribute (nested values become their JSON text, redacted too), so nothing the printed line hides can leave through the export.
 * Severity per the OpenTelemetry data model; trace and span ids of the active span (the request, or the dispatch handler).
 */
final class OtlpLogHandler extends AbstractProcessingHandler
{
    private const MAX_ATTRIBUTES = 128;
    private const MAX_VALUE = 8192;
    private const NAMES = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'];

    /** a log line written while exporting (by the SDK itself) is not exported again */
    private static bool $busy = false;

    public function __construct(int|string|Level $level = Level::Debug)
    {
        parent::__construct($level, true);
    }

    protected function write(LogRecord $record): void
    {
        if (self::$busy || !LogExport::enabled()) {
            return;
        }
        self::$busy = true;
        try {
            LogExport::emit(self::toOtel($record));
        } catch (\Throwable) {
            // export never affects the application
        } finally {
            self::$busy = false;
        }
    }

    public static function toOtel(LogRecord $record): OtelLogRecord
    {
        $severity = Severity::fromPsr3($record->level->toPsrLogLevel());
        $nanos = (int) $record->datetime->format('Uu') * 1000;
        $attributes = ['logger' => $record->channel];
        foreach ($record->extra + $record->context as $k => $v) {
            if (count($attributes) >= self::MAX_ATTRIBUTES) {
                break;
            }
            $a = self::attribute($v);
            if ($a !== null) {
                $attributes[(string) $k] = $a;
            }
        }
        return (new OtelLogRecord(self::text(Redaction::apply($record->message))))
            ->setTimestamp($nanos)->setObservedTimestamp($nanos)
            ->setSeverityNumber($severity)->setSeverityText(self::NAMES[intdiv($severity->value - 1, 4)])
            ->setAttributes($attributes)->setContext(self::context());
    }

    /** a field as an attribute: scalars as they are, everything else as its JSON text; strings redacted and bounded */
    private static function attribute(mixed $v): string|int|float|bool|null
    {
        if ($v === null) {
            return null;
        }
        if (is_int($v) || is_float($v) || is_bool($v)) {
            return $v;
        }
        if ($v instanceof \Throwable) {
            $v = ['error' => $v::class, 'stack' => (string) $v];
        }
        if (!is_string($v)) {
            $v = $v instanceof \Stringable && !$v instanceof \JsonSerializable ? (string) $v
                : json_encode($v, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE | JSON_PARTIAL_OUTPUT_ON_ERROR);
            if (!is_string($v)) {
                return null;
            }
        }
        return self::text(Redaction::apply($v));
    }

    private static function text(string $s): string
    {
        return strlen($s) > self::MAX_VALUE ? mb_strcut($s, 0, self::MAX_VALUE, 'UTF-8') : $s;
    }

    /** the active span; else the trace PSO correlates this line with (Correlation), so a record is never detached from its request */
    private static function context(): ?\OpenTelemetry\Context\ContextInterface
    {
        if (Span::getCurrent()->getContext()->isValid()) {
            return null; // the SDK reads the current context
        }
        $tp = Correlation::traceparent();
        if ($tp !== null && preg_match('/^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/D', $tp, $m) === 1) {
            $sc = SpanContext::create($m[1], $m[2], (hexdec($m[3]) & 1) === 1 ? TraceFlags::SAMPLED : TraceFlags::DEFAULT);
            return Context::getRoot()->withContextValue(Span::wrap($sc));
        }
        return null;
    }
}
