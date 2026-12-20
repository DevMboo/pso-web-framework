<?php

declare(strict_types=1);

namespace Pso\Observability;

use Illuminate\Log\Logger;
use Monolog\Logger as Monolog;

/**
 * The "tap" of the "pso" log channel when PSO_OTEL_LOGS=true: adds OtlpLogHandler next to the printing handler, at the same level. The
 * channel's processors (PsoLogProcessor: redaction, service, correlationId, traceId) run before every handler, the export included.
 */
final class OtlpLogTap
{
    public function __invoke(Logger $logger, string $level = 'debug'): void
    {
        $monolog = $logger->getLogger();
        if ($monolog instanceof Monolog && LogExport::enabled()) {
            $monolog->pushHandler(new OtlpLogHandler(Monolog::toMonologLevel($level)));
        }
    }
}
