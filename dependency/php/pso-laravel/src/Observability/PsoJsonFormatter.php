<?php

declare(strict_types=1);

namespace Pso\Observability;

use Monolog\Formatter\JsonFormatter;
use Monolog\LogRecord;
use Monolog\Processor\ProcessorInterface;
use Pso\Http\Correlation;

/** One JSON object per line with the PSO field names (ts, level, logger, message, service, correlationId, traceId + context). */
final class PsoJsonFormatter extends JsonFormatter
{
    public function format(LogRecord $record): string
    {
        $o = ['ts' => $record->datetime->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z'), 'level' => strtolower($record->level->getName()),
            'logger' => $record->channel, 'message' => $record->message] + $record->extra;
        foreach ($record->context as $k => $v) {
            if (!array_key_exists($k, $o)) {
                $o[$k] = $v;
            }
        }
        return json_encode($o, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE | JSON_PARTIAL_OUTPUT_ON_ERROR) . "\n";
    }
}
