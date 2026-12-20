<?php

declare(strict_types=1);

namespace Pso\Observability;

use OpenTelemetry\API\Common\Time\Clock;
use OpenTelemetry\API\Logs\LoggerInterface;
use OpenTelemetry\API\Logs\LogRecord;
use OpenTelemetry\Contrib\Otlp\LogsExporter;
use OpenTelemetry\Contrib\Otlp\OtlpHttpTransportFactory;
use OpenTelemetry\SDK\Common\Attribute\Attributes;
use OpenTelemetry\SDK\Logs\LoggerProvider;
use OpenTelemetry\SDK\Logs\LoggerProviderInterface;
use OpenTelemetry\SDK\Logs\LogRecordExporterInterface;
use OpenTelemetry\SDK\Logs\Processor\BatchLogRecordProcessor;
use OpenTelemetry\SDK\Resource\ResourceInfo;
use OpenTelemetry\SDK\Resource\ResourceInfoFactory;

/**
 * OTLP export of the log lines (opt-in): OTEL_EXPORTER_OTLP_ENDPOINT set AND PSO_OTEL_LOGS=true. The records go to <endpoint>/v1/logs with
 * the official OpenTelemetry logs SDK (LoggerProvider, bounded BatchLogRecordProcessor, OTLP HTTP LogsExporter) and the same protocol,
 * headers and service name as the traces. OtlpLogHandler hands over every line the "pso" log channel prints, already redacted.
 *
 * PHP has no background thread: the queue (bounded: MAX_QUEUE records, then new ones are dropped) is exported after the response is sent,
 * after each message of the pso:work worker (Tracing::flush), every few seconds by the worker loop, and at shutdown. Export failures are
 * swallowed. Without the flag nothing is installed: no provider, no handler.
 */
final class LogExport
{
    public const MAX_QUEUE = 2048;
    public const MAX_BATCH = 512;

    private static ?LoggerProviderInterface $provider = null;
    private static ?LoggerInterface $logger = null;
    private static bool $shutdownRegistered = false;

    /** @param array{service: string, endpoint: ?string, protocol: string, headers: array<string, string>, enabled: bool, logs?: bool} $s Tracing::settings() */
    public static function configure(array $s): void
    {
        if (self::$provider !== null || $s['endpoint'] === null || !($s['logs'] ?? false)) {
            return;
        }
        $type = $s['protocol'] === 'http/json' ? 'application/json' : 'application/x-protobuf';
        $transport = (new OtlpHttpTransportFactory())->create(rtrim($s['endpoint'], '/') . '/v1/logs', $type, $s['headers'], null, 5.0);
        self::install(new LogsExporter($transport), $s['service']);
    }

    /** Installs the provider with $exporter (configure(), or an in-memory exporter in tests). */
    public static function install(LogRecordExporterInterface $exporter, string $service): void
    {
        // autoFlush off: a log call never exports synchronously (never on the request path); flush() does, beyond MAX_QUEUE lines are dropped
        $processor = new BatchLogRecordProcessor($exporter, Clock::getDefault(), self::MAX_QUEUE, 5000, 10_000, self::MAX_BATCH, false);
        $resource = ResourceInfoFactory::emptyResource()->merge(ResourceInfo::create(Attributes::create(['service.name' => $service, 'service.namespace' => 'pso'])));
        self::$provider = LoggerProvider::builder()->addLogRecordProcessor($processor)->setResource($resource)->build();
        self::$logger = self::$provider->getLogger('pso', '0.3.0');
        if (!self::$shutdownRegistered) {
            self::$shutdownRegistered = true;
            register_shutdown_function(static fn () => self::shutdown());
        }
    }

    public static function enabled(): bool
    {
        return self::$logger !== null;
    }

    /** Queues one record (never throws: a log line must not fail the code that logged it). */
    public static function emit(LogRecord $record): void
    {
        try {
            self::$logger?->emit($record);
        } catch (\Throwable) {
            // dropped
        }
    }

    /** Exports what is queued; bounded by the transport timeout, never fails the caller. */
    public static function flush(): void
    {
        try {
            self::$provider?->forceFlush();
        } catch (\Throwable) {
            // a collector that is gone must not fail the response or the worker
        }
    }

    /** Flushes and closes (process end). */
    public static function shutdown(): void
    {
        $p = self::$provider;
        self::$provider = null;
        self::$logger = null;
        try {
            $p?->shutdown();
        } catch (\Throwable) {
            // shutting down
        }
    }
}
