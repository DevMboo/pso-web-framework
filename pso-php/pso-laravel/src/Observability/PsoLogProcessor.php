<?php

declare(strict_types=1);

namespace Pso\Observability;

use Monolog\Formatter\JsonFormatter;
use Monolog\LogRecord;
use Monolog\Processor\ProcessorInterface;
use Pso\Http\Correlation;

/** Monolog processor: redacts the message and string context values, adds service, correlationId and traceId. */
final class PsoLogProcessor implements ProcessorInterface
{
    public function __construct(private readonly string $service)
    {
    }

    public function __invoke(LogRecord $record): LogRecord
    {
        $extra = ['service' => $this->service];
        if (($c = Correlation::current()) !== null) {
            $extra['correlationId'] = $c;
        }
        if (($t = Correlation::traceId()) !== null) {
            $extra['traceId'] = $t;
        }
        $context = [];
        foreach ($record->context as $k => $v) {
            $context[$k] = is_string($v) ? Redaction::apply($v) : ($v instanceof \Throwable ? ['error' => $v::class, 'stack' => Redaction::apply((string) $v)] : $v);
        }
        return $record->with(message: Redaction::apply($record->message), context: $context, extra: $record->extra + $extra);
    }
}
