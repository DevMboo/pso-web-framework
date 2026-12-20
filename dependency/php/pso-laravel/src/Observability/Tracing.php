<?php

declare(strict_types=1);

namespace Pso\Observability;

use OpenTelemetry\API\Trace\Propagation\TraceContextPropagator;
use OpenTelemetry\API\Trace\SpanKind;
use OpenTelemetry\API\Trace\StatusCode;
use OpenTelemetry\API\Trace\TracerInterface;
use OpenTelemetry\Context\Context;
use OpenTelemetry\Contrib\Otlp\OtlpHttpTransportFactory;
use OpenTelemetry\Contrib\Otlp\SpanExporter;
use OpenTelemetry\SDK\Common\Attribute\Attributes;
use OpenTelemetry\SDK\Resource\ResourceInfo;
use OpenTelemetry\SDK\Resource\ResourceInfoFactory;
use OpenTelemetry\SDK\Trace\Sampler\AlwaysOnSampler;
use OpenTelemetry\SDK\Trace\Sampler\ParentBased;
use OpenTelemetry\SDK\Trace\SpanProcessor\BatchSpanProcessorBuilder;
use OpenTelemetry\SDK\Trace\TracerProvider;
use Pso\Settings\ConfigurationException;

/**
 * Distributed tracing with OpenTelemetry: W3C Trace Context in and out, server, client, producer and consumer spans, OTLP export.
 *
 * The configuration every PSO runtime reads: OTEL_EXPORTER_OTLP_ENDPOINT turns export on (spans go to <endpoint>/v1/traces); without it spans
 * are still created and propagated (log lines carry their trace id) and nothing is sent. OTEL_EXPORTER_OTLP_PROTOCOL http/protobuf (default)
 * or http/json, OTEL_EXPORTER_OTLP_HEADERS, OTEL_SERVICE_NAME, PSO_OTEL_TRACES=false, PSO_OTEL_LOGS=true (log records too: LogExport); in production a remote endpoint must be https.
 * Spans hold the method, the route, the path, the status, the peer service and the event type and channel: never bodies, headers, query
 * strings or credentials. An unreachable collector costs a dropped batch, never a request.
 */
final class Tracing
{
    private static ?TracerProvider $provider = null;
    private static ?TracerInterface $tracer = null;

    /** @param array<string, string> $env @return array{service: string, endpoint: ?string, protocol: string, headers: array<string, string>, enabled: bool} */
    public static function settings(array $env, string $service, bool $production): array
    {
        $problems = [];
        $raw = ($env['OTEL_EXPORTER_OTLP_ENDPOINT'] ?? '') !== '' ? $env['OTEL_EXPORTER_OTLP_ENDPOINT'] : null;
        if ($raw !== null) {
            $u = parse_url($raw);
            if ($u === false || !in_array($u['scheme'] ?? '', ['http', 'https'], true) || ($u['host'] ?? '') === '') {
                $problems[] = 'OTEL_EXPORTER_OTLP_ENDPOINT must be an http:// or https:// URL';
            } elseif (isset($u['user']) || isset($u['pass'])) {
                $problems[] = 'OTEL_EXPORTER_OTLP_ENDPOINT must not contain credentials; use OTEL_EXPORTER_OTLP_HEADERS';
            } elseif ($production && $u['scheme'] === 'http' && !in_array($u['host'], ['localhost', '127.0.0.1', '[::1]', '::1'], true)) {
                $problems[] = 'in production a remote OTLP endpoint must use https://';
            }
        }
        $protocol = ($env['OTEL_EXPORTER_OTLP_PROTOCOL'] ?? '') !== '' ? $env['OTEL_EXPORTER_OTLP_PROTOCOL'] : 'http/protobuf';
        if (!in_array($protocol, ['http/protobuf', 'http/json'], true)) {
            $problems[] = 'OTEL_EXPORTER_OTLP_PROTOCOL must be "http/protobuf" or "http/json" (gRPC is not supported)';
        }
        $headers = [];
        foreach (array_filter(array_map('trim', explode(',', $env['OTEL_EXPORTER_OTLP_HEADERS'] ?? ''))) as $part) {
            $i = strpos($part, '=');
            if ($i === false || $i < 1 || !preg_match('/^[A-Za-z0-9-]+$/D', substr($part, 0, $i))) {
                $problems[] = 'OTEL_EXPORTER_OTLP_HEADERS must look like name=value,name2=value2';
                break;
            }
            $headers[substr($part, 0, $i)] = substr($part, $i + 1);
        }
        $logs = $env['PSO_OTEL_LOGS'] ?? '';
        if (!in_array($logs, ['', 'true', 'false'], true)) {
            $problems[] = 'PSO_OTEL_LOGS must be "true" or "false"';
        }
        if ($problems !== []) {
            throw new ConfigurationException($problems);
        }
        return ['service' => ($env['OTEL_SERVICE_NAME'] ?? '') !== '' ? $env['OTEL_SERVICE_NAME'] : $service, 'endpoint' => $raw, 'protocol' => $protocol, 'headers' => $headers,
            'enabled' => strtolower($env['PSO_OTEL_TRACES'] ?? 'true') !== 'false', 'logs' => $logs === 'true'];
    }

    /** @param array{service: string, endpoint: ?string, protocol: string, headers: array<string, string>, enabled: bool} $s */
    public static function configure(array $s): void
    {
        if (self::$provider !== null) {
            return;
        }
        $processors = [];
        if ($s['endpoint'] !== null && $s['enabled']) {
            $type = $s['protocol'] === 'http/json' ? 'application/json' : 'application/x-protobuf';
            $transport = (new OtlpHttpTransportFactory())->create(rtrim($s['endpoint'], '/') . '/v1/traces', $type, $s['headers'], null, 5.0);
            $processors[] = (new BatchSpanProcessorBuilder(new SpanExporter($transport)))->build();
        }
        $resource = ResourceInfoFactory::emptyResource()->merge(ResourceInfo::create(Attributes::create(['service.name' => $s['service'], 'service.namespace' => 'pso'])));
        self::$provider = new TracerProvider($processors, new ParentBased(new AlwaysOnSampler()), $resource);
        self::$tracer = self::$provider->getTracer('pso', '0.3.0');
    }

    /**
     * Exports what is queued (end of a request, each message of the worker): spans and, with PSO_OTEL_LOGS=true, log records. Bounded by
     * the transport timeout, never fails the caller.
     */
    public static function flush(): void
    {
        try {
            self::$provider?->forceFlush();
        } catch (\Throwable) {
            // a collector that is gone must not fail the response or the shutdown
        }
        LogExport::flush();
    }

    private static function tracer(): TracerInterface
    {
        if (self::$tracer === null) {
            self::configure(['service' => 'pso', 'endpoint' => null, 'protocol' => 'http/protobuf', 'headers' => [], 'enabled' => true]);
        }
        return self::$tracer;
    }

    /** @param array<string, string> $carrier */
    private static function parent(array $carrier): Context
    {
        return TraceContextPropagator::getInstance()->extract(array_change_key_case(array_filter($carrier, fn ($v) => is_string($v) && $v !== '')));
    }

    /** @param array<string, ?string> $incoming traceparent / tracestate of the caller */
    public static function server(string $method, string $path, array $incoming): SpanHandle
    {
        $span = self::tracer()->spanBuilder($method)->setParent(self::parent($incoming))->setSpanKind(SpanKind::KIND_SERVER)
            ->setAttribute('http.request.method', $method)->setAttribute('url.path', $path)->startSpan();
        return new SpanHandle($span, $span->activate(), 'server', $method);
    }

    public static function client(string $service, string $method, string $path): SpanHandle
    {
        $span = self::tracer()->spanBuilder($method)->setSpanKind(SpanKind::KIND_CLIENT)->setAttribute('http.request.method', $method)
            ->setAttribute('server.address', $service)->setAttribute('url.path', explode('?', $path, 2)[0])->startSpan();
        return new SpanHandle($span, $span->activate(), 'client', $method);
    }

    public static function producer(string $type, string $channel): SpanHandle
    {
        $span = self::tracer()->spanBuilder("{$channel} publish")->setSpanKind(SpanKind::KIND_PRODUCER)->setAttribute('messaging.system', 'pso-dispatch')
            ->setAttribute('messaging.operation.type', 'publish')->setAttribute('messaging.destination.name', $channel)->setAttribute('pso.event.type', $type)->startSpan();
        return new SpanHandle($span, $span->activate(), 'producer', '');
    }

    public static function consumer(string $type, string $channel, string $group, string $id, ?string $traceparent, ?string $tracestate): SpanHandle
    {
        $span = self::tracer()->spanBuilder("{$channel} process")->setParent(self::parent(['traceparent' => $traceparent, 'tracestate' => $tracestate]))
            ->setSpanKind(SpanKind::KIND_CONSUMER)->setAttribute('messaging.system', 'pso-dispatch')->setAttribute('messaging.operation.type', 'process')
            ->setAttribute('messaging.destination.name', $channel)->setAttribute('messaging.consumer.group.name', $group)->setAttribute('messaging.message.id', $id)
            ->setAttribute('pso.event.type', $type)->startSpan();
        return new SpanHandle($span, $span->activate(), 'consumer', '');
    }

    /** For tests: replaces the provider (an in-memory exporter). */
    public static function useProvider(TracerProvider $provider): void
    {
        self::$provider = $provider;
        self::$tracer = $provider->getTracer('pso', '0.3.0');
    }
}
